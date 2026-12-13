import { describe, expect, it } from "bun:test";

import type { EntityManager } from "@mikro-orm/postgresql";
import { NotFoundException } from "@nestjs/common";
import type { EventEmitter2 } from "@nestjs/event-emitter";
import type { AnalyticsErasureService } from "src/analytics/analytics-erasure.service";
import { AccountLifecycle, desiredRole, SELF_DELETE_GRACE_DAYS } from "src/auth/account-lifecycle";
import type { SessionService } from "src/auth/session.service";
import type { AppConfig } from "src/config/app-config";
import { Route } from "src/entities/route.entity";
import { User } from "src/entities/user.entity";
import { USER_UNDELETED } from "src/telemetry/domain-events";

// AccountLifecycle through its interface on an in-memory EntityManager that
// records every write in order. The real database path runs in the
// integration suite (account-lifecycle, admin, auth specs).

type Write =
	| { sql: string; params: unknown[] }
	| { flush: Partial<User> }
	| { flushRoute: { id: number; deletedAt?: Date } }
	| { sessionsRevoked: number; reason?: string }
	| { eventsErased: number }
	| { transaction: { sql: string; params: unknown[] }[] }
	| { event: string; payload: unknown }
	| "cleared";

interface Harness {
	lifecycle: AccountLifecycle;
	writes: Write[];
	lookups: unknown[];
}

interface World {
	routes?: Route[];
	expired?: User[];
	adminEmails?: string[];
}

function makeLifecycle(user: User | null, world: World = {}): Harness {
	const writes: Write[] = [];
	const lookups: unknown[] = [];
	const persisted = new Set<User>();
	const routes = world.routes ?? [];
	const flushedRoutes = new Map<Route, Date | undefined>(routes.map((route) => [route, route.deletedAt]));
	const em = {
		findOne: async (entity: unknown, where: unknown, options?: unknown) => {
			if (entity !== User) throw new Error("unexpected lookup");
			lookups.push(options === undefined ? { where } : { where, options });
			return user;
		},
		find: async (entity: unknown, where: unknown, options?: unknown) => {
			lookups.push(options === undefined ? { find: entity, where } : { find: entity, where, options });
			if (entity === Route) return routes;
			if (entity === User) return world.expired ?? [];
			throw new Error("unexpected find");
		},
		getConnection: () => ({
			execute: async (sql: string, params: unknown[]) => {
				writes.push({ sql, params });
				return [];
			},
		}),
		persist(entity: User) {
			persisted.add(entity);
			return em;
		},
		flush: async () => {
			for (const entity of persisted) {
				const { deletedAt, deletionStatus, deletionRequestedAt } = entity;
				writes.push({ flush: { deletedAt, deletionStatus, deletionRequestedAt } });
			}
			persisted.clear();
			// Loaded Routes are managed: a flush writes whatever changed on them.
			for (const route of routes) {
				if (flushedRoutes.get(route) === route.deletedAt) continue;
				flushedRoutes.set(route, route.deletedAt);
				writes.push({ flushRoute: { id: route.id, deletedAt: route.deletedAt } });
			}
		},
		transactional: async (work: (tx: unknown) => Promise<void>) => {
			const statements: { sql: string; params: unknown[] }[] = [];
			await work({
				execute: async (sql: string, params: unknown[]) => {
					statements.push({ sql, params });
				},
			});
			writes.push({ transaction: statements });
		},
		clear: () => {
			writes.push("cleared");
		},
	};
	const sessions = {
		invalidateUserSessions: async (userId: number, reason?: string) => {
			writes.push(reason === undefined ? { sessionsRevoked: userId } : { sessionsRevoked: userId, reason });
		},
	};
	const analytics = {
		eraseUserEvents: async (userId: number) => {
			writes.push({ eventsErased: userId });
			return userId === 8 ? null : 3;
		},
	};
	const events = {
		emit: (event: string, payload: unknown) => {
			writes.push({ event, payload });
			return true;
		},
	};
	const config = { auth: { adminEmails: world.adminEmails ?? [] } };
	return {
		lifecycle: new AccountLifecycle(
			em as unknown as EntityManager,
			sessions as unknown as SessionService,
			analytics as unknown as AnalyticsErasureService,
			events as unknown as EventEmitter2,
			config as unknown as AppConfig,
		),
		writes,
		lookups,
	};
}

function userWith(fields: Partial<User>): User {
	return Object.assign(new User(), { id: 7, email: "ada@example.com" }, fields);
}

const REVIVE_ROUTES = { sql: `update "route" set "deleted_at" = null where "user_id" = ?`, params: [7] };
const RESTORED = { deletedAt: undefined, deletionStatus: "active", deletionRequestedAt: undefined } as const;
const DELETED_AT = new Date("2026-11-01T10:00:00Z");

describe("AccountLifecycle.restore (admin, ADR 0016)", () => {
	it("restores a soft-deleted User and revives every Route they own", async () => {
		const { lifecycle, writes, lookups } = makeLifecycle(userWith({ deletedAt: DELETED_AT }));
		await lifecycle.restore(7);
		expect(lookups).toEqual([{ where: { id: 7 }, options: { filters: { softDelete: false } } }]);
		expect(writes).toEqual([REVIVE_ROUTES, { flush: RESTORED }]);
	});

	it("also cancels a pending erasure", async () => {
		const { lifecycle, writes } = makeLifecycle(
			userWith({ deletedAt: DELETED_AT, deletionStatus: "pending_hard_delete", deletionRequestedAt: DELETED_AT }),
		);
		await lifecycle.restore(7);
		expect(writes).toEqual([REVIVE_ROUTES, { flush: RESTORED }]);
	});

	it("is a 404 for an unknown User, with nothing written", async () => {
		const { lifecycle, writes } = makeLifecycle(null);
		const error = await lifecycle.restore(7).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("User 7 not found");
		expect(writes).toEqual([]);
	});
});

describe("AccountLifecycle.cancelErasure (self, ADR 0017)", () => {
	it("restores a User with a pending erasure, then revives their Routes", async () => {
		const user = userWith({
			deletedAt: DELETED_AT,
			deletionStatus: "pending_hard_delete",
			deletionRequestedAt: DELETED_AT,
		});
		const { lifecycle, writes } = makeLifecycle(user);
		expect(await lifecycle.cancelErasure(7)).toBe(user);
		expect(writes).toEqual([{ flush: RESTORED }, REVIVE_ROUTES]);
	});

	it("returns a User with nothing pending untouched, even when soft-deleted by an admin", async () => {
		const user = userWith({ deletedAt: DELETED_AT });
		const { lifecycle, writes } = makeLifecycle(user);
		expect(await lifecycle.cancelErasure(7)).toBe(user);
		expect(user.deletedAt).toBe(DELETED_AT);
		expect(writes).toEqual([]);
	});

	it("is a 404 for an unknown User", async () => {
		const { lifecycle } = makeLifecycle(null);
		const error = await lifecycle.cancelErasure(7).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("User with ID 7 not found");
	});
});

describe("AccountLifecycle.completeSignIn (Google relogin, ADRs 0015-0017)", () => {
	it("revives a User an admin soft-deleted, with their Routes, and emits USER_UNDELETED", async () => {
		const user = userWith({ deletedAt: DELETED_AT });
		const { lifecycle, writes } = makeLifecycle(null);
		expect(await lifecycle.completeSignIn(user, "ada@example.com")).toBe(true);
		expect(user.deletedAt).toBeUndefined();
		expect(writes).toEqual([
			{ sql: `update "user" set "deleted_at" = null where "id" = ?`, params: [7] },
			REVIVE_ROUTES,
			{ event: USER_UNDELETED, payload: { userId: 7 } },
		]);
	});

	it("lets a User with a pending erasure in without reviving their Routes", async () => {
		const user = userWith({
			deletedAt: DELETED_AT,
			deletionStatus: "pending_hard_delete",
			deletionRequestedAt: DELETED_AT,
		});
		const { lifecycle, writes } = makeLifecycle(null);
		expect(await lifecycle.completeSignIn(user, "ada@example.com")).toBe(true);
		expect(user.deletedAt).toBeUndefined();
		// Still pending: the app shows the cancel-deletion screen.
		expect(user.deletionStatus).toBe("pending_hard_delete");
		expect(user.deletionRequestedAt).toBe(DELETED_AT);
		expect(writes).toEqual([{ sql: `update "user" set "deleted_at" = null where "id" = ?`, params: [7] }]);
	});

	it("leaves an active User alone when ADMIN_EMAILS is unset", async () => {
		const user = userWith({ role: "admin" });
		const { lifecycle, writes } = makeLifecycle(null);
		expect(await lifecycle.completeSignIn(user, "ada@example.com")).toBe(false);
		expect(user.role).toBe("admin");
		expect(writes).toEqual([]);
	});

	it("reconciles the role from ADMIN_EMAILS for the signed-in address, both ways", async () => {
		const promoted = userWith({ role: "user" });
		const { lifecycle } = makeLifecycle(null, { adminEmails: ["ada@example.com"] });
		expect(await lifecycle.completeSignIn(promoted, "ada@example.com")).toBe(true);
		expect(promoted.role).toBe("admin");

		const demoted = userWith({ role: "admin" });
		expect(await lifecycle.completeSignIn(demoted, "bob@example.com")).toBe(true);
		expect(demoted.role).toBe("user");

		const unchanged = userWith({ role: "admin" });
		expect(await lifecycle.completeSignIn(unchanged, "ada@example.com")).toBe(false);
	});
});

describe("desiredRole (ADR 0015)", () => {
	it("is null when reconciliation is off, so the stored role stands", () => {
		expect(desiredRole([], "ada@example.com")).toBeNull();
	});

	it("is admin for an allowlisted address in any case, user otherwise", () => {
		expect(desiredRole(["ada@example.com"], "Ada@Example.com")).toBe("admin");
		expect(desiredRole(["ada@example.com"], "bob@example.com")).toBe("user");
	});
});

describe("AccountLifecycle.softDelete (admin moderation, ADR 0016)", () => {
	it("soft-deletes the User and their live Routes in one statement, then revokes sessions as admin_revoked", async () => {
		const user = userWith({});
		const { lifecycle, writes, lookups } = makeLifecycle(user);
		await lifecycle.softDelete(7);
		// The soft-delete filter applies: an already deleted User is a 404.
		expect(lookups).toEqual([{ where: { id: 7 } }]);
		const at = user.deletedAt;
		expect(at).toBeInstanceOf(Date);
		expect(user.deletionStatus).toBe("active");
		expect(writes).toEqual([
			{
				sql: `update "route" set "deleted_at" = ? where "user_id" = ? and "deleted_at" is null`,
				params: [at, 7],
			},
			{ flush: { deletedAt: at, deletionStatus: "active", deletionRequestedAt: undefined } },
			{ sessionsRevoked: 7, reason: "admin_revoked" },
		]);
	});

	it("is a 404 for an unknown or already deleted User, with nothing written", async () => {
		const { lifecycle, writes } = makeLifecycle(null);
		const error = await lifecycle.softDelete(7).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("User 7 not found");
		expect(writes).toEqual([]);
	});
});

describe("AccountLifecycle.requestErasure (self, ADR 0017)", () => {
	it("marks the User pending, soft-deletes their live Routes through the ORM, then revokes sessions", async () => {
		const user = userWith({});
		const routes = [Object.assign(new Route(), { id: 1 }), Object.assign(new Route(), { id: 2 })];
		const { lifecycle, writes, lookups } = makeLifecycle(user, { routes });
		await lifecycle.requestErasure(7);
		expect(lookups).toEqual([{ where: { id: 7 } }, { find: Route, where: { user: 7 } }]);
		const at = user.deletedAt;
		expect(at).toBeInstanceOf(Date);
		expect(user.deletionRequestedAt).toBe(at);
		expect(writes).toEqual([
			{ flush: { deletedAt: at, deletionStatus: "pending_hard_delete", deletionRequestedAt: at } },
			{ flushRoute: { id: 1, deletedAt: at } },
			{ flushRoute: { id: 2, deletedAt: at } },
			{ sessionsRevoked: 7 },
		]);
	});

	it("is a 404 for an unknown User", async () => {
		const { lifecycle, writes } = makeLifecycle(null);
		const error = await lifecycle.requestErasure(7).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("User with ID 7 not found");
		expect(writes).toEqual([]);
	});
});

describe("AccountLifecycle.purgeExpiredErasures (ADR 0017, ADR 0020)", () => {
	it("does nothing when no erasure is past the grace window", async () => {
		const { lifecycle, writes, lookups } = makeLifecycle(null);
		expect(await lifecycle.purgeExpiredErasures()).toBe(0);
		expect(writes).toEqual([]);
		const [lookup] = lookups as { where: { deletionRequestedAt: { $lt: Date } }; options: unknown }[];
		expect(lookup?.options).toEqual({ filters: { softDelete: false } });
		const cutoffAgeDays = (Date.now() - (lookup?.where.deletionRequestedAt.$lt.getTime() ?? 0)) / 86_400_000;
		expect(Math.round(cutoffAgeDays)).toBe(SELF_DELETE_GRACE_DAYS);
	});

	it("erases analytics per User, then hard-deletes owned rows and the Users in one transaction", async () => {
		const expired = [userWith({ id: 7 }), userWith({ id: 8 })];
		const { lifecycle, writes } = makeLifecycle(null, { expired });
		expect(await lifecycle.purgeExpiredErasures()).toBe(2);
		const ids = [7, 8];
		expect(writes).toEqual([
			{ eventsErased: 7 },
			// A broken analytics backend (null) does not stop the purge.
			{ eventsErased: 8 },
			{
				transaction: [
					{ sql: `delete from "route" where "user_id" in (?,?)`, params: ids },
					{ sql: `delete from "collection" where "user_id" in (?,?)`, params: ids },
					{ sql: `delete from "personal_access_token" where "user_id" in (?,?)`, params: ids },
					{ sql: `delete from "session" where "user_id" in (?,?)`, params: ids },
					{ sql: `delete from "user" where "id" in (?,?)`, params: ids },
				],
			},
			"cleared",
		]);
	});
});
