import { EntityManager } from "@mikro-orm/postgresql";
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";

import { AnalyticsErasureService } from "../analytics/analytics-erasure.service";
import type { AppConfig } from "../config/app-config";
import { APP_CONFIG } from "../config/config.module";
import { Route } from "../entities/route.entity";
import { User, type UserRole } from "../entities/user.entity";
import { USER_UNDELETED, type UserUndeletedEvent } from "../telemetry/domain-events";
import { SessionService } from "./session.service";

// Days of grace between self-initiated deletion and the hard delete.
// Per ADR 0017. If you change this, update the ADR + UI copy + tests.
export const SELF_DELETE_GRACE_DAYS = 30;

// The User account lifecycle (ADR 0016 soft delete, ADR 0017 self-initiated
// erasure) in one place. A User is `active`, soft-deleted by an admin
// (`deletedAt` set, status still `active`, reversible by relogin or admin
// restore), or `pending_hard_delete` (asked to be erased; cancellable until
// the grace window ends). Every transition, and the cascade onto the User's
// Routes, is spelled out here and nowhere else; callers name the transition.
//
// ADMIN_EMAILS role reconciliation (ADR 0015): the role an address should
// have, or null when reconciliation is off (allowlist empty), in which case
// the role on the row stands.
export function desiredRole(adminEmails: readonly string[], email: string): UserRole | null {
	if (adminEmails.length === 0) return null;
	return adminEmails.includes(email.toLowerCase()) ? "admin" : "user";
}

// Provided by AuthModule rather than UsersModule: Google sign-in revives soft-
// deleted Users, and UsersModule already imports AuthModule.
@Injectable()
export class AccountLifecycle {
	private readonly logger = new Logger(AccountLifecycle.name);

	constructor(
		private readonly em: EntityManager,
		private readonly sessionService: SessionService,
		private readonly analyticsErasure: AnalyticsErasureService,
		private readonly events: EventEmitter2,
		@Inject(APP_CONFIG)
		private readonly config: AppConfig,
	) {}

	// A returning User proved `signInEmail` through Google. Brings an account
	// back to life and reconciles its role; returns whether the loaded entity
	// changed and needs a flush, which the caller does with its own changes.
	//
	// - Soft-deleted by an admin (ADR 0016): the User and their Routes come
	//   back, and USER_UNDELETED is emitted.
	// - Pending erasure (ADR 0017): the User asked to be erased, so the Routes
	//   stay deleted; only the User row's deletedAt clears, so the session works
	//   and the app shows the cancel-deletion screen.
	// - The role follows ADMIN_EMAILS for the signed-in address (ADR 0015).
	async completeSignIn(user: User, signInEmail: string): Promise<boolean> {
		let mutated = false;
		const isPendingHardDelete = user.deletionStatus === "pending_hard_delete";
		if (user.deletedAt && !isPendingHardDelete) {
			await this.undelete(user.id);
			user.deletedAt = undefined;
			mutated = true;
			this.events.emit(USER_UNDELETED, { userId: user.id } satisfies UserUndeletedEvent);
		} else if (user.deletedAt && isPendingHardDelete) {
			await this.em.getConnection().execute(`update "user" set "deleted_at" = null where "id" = ?`, [user.id]);
			user.deletedAt = undefined;
			mutated = true;
		}
		const role = desiredRole(this.config.auth.adminEmails, signInEmail);
		if (role && user.role !== role) {
			user.role = role;
			mutated = true;
		}
		return mutated;
	}

	// Admin moderation soft delete (ADR 0016). Status stays `active`, so the
	// User comes back on relogin or admin restore. Soft-deletes the Routes that
	// are still live and revokes every session.
	async softDelete(userId: number): Promise<void> {
		const user = await this.em.findOne(User, { id: userId });
		if (!user) throw new NotFoundException(`User ${userId} not found`);

		const now = new Date();
		user.deletedAt = now;
		await this.em
			.getConnection()
			.execute(`update "route" set "deleted_at" = ? where "user_id" = ? and "deleted_at" is null`, [now, userId]);
		await this.em.persist(user).flush();
		await this.sessionService.invalidateUserSessions(userId, "admin_revoked");
	}

	// The User asks to be erased (ADR 0017): `pending_hard_delete` with the
	// request time, the User and their live Routes soft-deleted, every session
	// revoked. purgeExpiredErasures hard-deletes after the grace window.
	//
	// This cascade goes through the ORM, so the Routes' updated_at moves; the
	// admin cascade above is one SQL statement and leaves it alone. Kept as is
	// until that difference is decided.
	async requestErasure(userId: number): Promise<void> {
		const user = await this.em.findOne(User, { id: userId });
		if (!user) {
			throw new NotFoundException(`User with ID ${userId} not found`);
		}
		const now = new Date();
		user.deletedAt = now;
		user.deletionStatus = "pending_hard_delete";
		user.deletionRequestedAt = now;

		const routes = await this.em.find(Route, { user: userId });
		for (const route of routes) {
			route.deletedAt = now;
		}

		await this.em.persist(user).flush();
		await this.em.flush();
		await this.sessionService.invalidateUserSessions(userId);
	}

	// Admin restore (ADR 0016): clears the soft delete and, if the User had
	// asked to be erased, cancels that too. Revives every Route the User owns.
	async restore(userId: number): Promise<void> {
		const user = await this.em.findOne(User, { id: userId }, { filters: { softDelete: false } });
		if (!user) throw new NotFoundException(`User ${userId} not found`);
		user.deletedAt = undefined;
		if (user.deletionStatus === "pending_hard_delete") {
			user.deletionStatus = "active";
			user.deletionRequestedAt = undefined;
		}
		await this.reviveRoutes(userId);
		await this.em.persist(user).flush();
	}

	// The User cancels their own pending erasure (ADR 0017). Restores the User
	// and revives their Routes. A User with nothing pending is returned as is.
	async cancelErasure(userId: number): Promise<User> {
		const user = await this.em.findOne(User, { id: userId }, { filters: { softDelete: false } });
		if (!user) {
			throw new NotFoundException(`User with ID ${userId} not found`);
		}
		if (user.deletionStatus !== "pending_hard_delete") {
			return user;
		}
		user.deletedAt = undefined;
		user.deletionStatus = "active";
		user.deletionRequestedAt = undefined;
		await this.em.persist(user).flush();
		await this.reviveRoutes(userId);
		return user;
	}

	// Relogin revive of an admin soft delete (ADR 0016): the User row and their
	// Routes come back. Writes straight to the database; the caller updates the
	// loaded entity.
	private async undelete(userId: number): Promise<void> {
		await this.em.getConnection().execute(`update "user" set "deleted_at" = null where "id" = ?`, [userId]);
		await this.reviveRoutes(userId);
	}

	// Hard-deletes Users whose erasure grace window has passed. Returns how
	// many went. Safe to call manually (e.g. in tests).
	async purgeExpiredErasures(): Promise<number> {
		const cutoff = new Date(Date.now() - SELF_DELETE_GRACE_DAYS * 24 * 60 * 60 * 1000);
		const expired = await this.em.find(
			User,
			{
				deletionStatus: "pending_hard_delete",
				deletionRequestedAt: { $lt: cutoff },
			},
			{ filters: { softDelete: false } },
		);
		if (expired.length === 0) return 0;

		const ids = expired.map((u) => u.id);

		// Erase the behavioural trail before the row goes, since the hash is
		// derived from the user id. Best-effort: a broken Umami must not strand
		// accounts in the pending state forever (ADR-0020).
		for (const id of ids) {
			const erased = await this.analyticsErasure.eraseUserEvents(id);
			if (erased !== null) {
				this.logger.log(`Erased ${erased} ProductEvents for user ${id}`);
			}
		}

		// Hard-delete in FK-safe order: owned rows whose foreign keys have no
		// ON DELETE rule (routes, collections, access tokens, sessions) go
		// first, then the user. Bypasses the soft-delete filter by using raw SQL
		// with explicit ids. Collection entries, shares, follows, auth methods,
		// verification tokens and entitlements cascade with the user or route;
		// payment and admin audit rows stay with the user cleared (ADR 0039). One
		// transaction, so a failure leaves every account intact for the next run.
		const placeholders = ids.map(() => "?").join(",");
		await this.em.transactional(async (em) => {
			for (const table of ["route", "collection", "personal_access_token", "session"]) {
				await em.execute(`delete from "${table}" where "user_id" in (${placeholders})`, ids);
			}
			await em.execute(`delete from "user" where "id" in (${placeholders})`, ids);
		});
		this.em.clear();
		return expired.length;
	}

	// Every Route the User owns comes back, including ones they had deleted
	// individually before the account went; the three restore paths have
	// always done this.
	private async reviveRoutes(userId: number): Promise<void> {
		await this.em.getConnection().execute(`update "route" set "deleted_at" = null where "user_id" = ?`, [userId]);
	}
}
