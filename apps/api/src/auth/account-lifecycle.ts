import { EntityManager } from "@mikro-orm/core";
import { Injectable, NotFoundException } from "@nestjs/common";

import { User } from "../entities/user.entity";

// The User account lifecycle (ADR 0016 soft delete, ADR 0017 self-initiated
// erasure) in one place. A User is `active`, soft-deleted by an admin
// (`deletedAt` set, status still `active`, reversible by relogin or admin
// restore), or `pending_hard_delete` (asked to be erased; cancellable until
// the grace window ends). Every transition, and the cascade onto the User's
// Routes, is spelled out here and nowhere else; callers name the transition.
//
// Provided by AuthModule rather than UsersModule: Google sign-in revives soft-
// deleted Users, and UsersModule already imports AuthModule.
@Injectable()
export class AccountLifecycle {
	constructor(private readonly em: EntityManager) {}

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
	async undelete(userId: number): Promise<void> {
		await this.em.getConnection().execute(`update "user" set "deleted_at" = null where "id" = ?`, [userId]);
		await this.reviveRoutes(userId);
	}

	// Every Route the User owns comes back, including ones they had deleted
	// individually before the account went; the three restore paths have
	// always done this.
	private async reviveRoutes(userId: number): Promise<void> {
		await this.em.getConnection().execute(`update "route" set "deleted_at" = null where "user_id" = ?`, [userId]);
	}
}
