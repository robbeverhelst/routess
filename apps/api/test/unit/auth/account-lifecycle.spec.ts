import { describe, expect, it } from "bun:test";

import type { EntityManager } from "@mikro-orm/core";
import { NotFoundException } from "@nestjs/common";
import { AccountLifecycle } from "src/auth/account-lifecycle";
import { User } from "src/entities/user.entity";

// AccountLifecycle through its interface on an in-memory EntityManager that
// records every write in order. The real database path runs in the
// integration suite (account-lifecycle, admin, auth specs).

type Write = { sql: string; params: unknown[] } | { flush: Partial<User> };

interface Harness {
	lifecycle: AccountLifecycle;
	writes: Write[];
	lookups: unknown[];
}

function makeLifecycle(user: User | null): Harness {
	const writes: Write[] = [];
	const lookups: unknown[] = [];
	const persisted = new Set<User>();
	const em = {
		findOne: async (entity: unknown, where: unknown, options: unknown) => {
			if (entity !== User) throw new Error("unexpected lookup");
			lookups.push({ where, options });
			return user;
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
		},
	};
	return { lifecycle: new AccountLifecycle(em as unknown as EntityManager), writes, lookups };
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

describe("AccountLifecycle.undelete (relogin revive, ADR 0016)", () => {
	it("clears the User row's soft delete, then revives their Routes", async () => {
		const { lifecycle, writes } = makeLifecycle(null);
		await lifecycle.undelete(7);
		expect(writes).toEqual([
			{ sql: `update "user" set "deleted_at" = null where "id" = ?`, params: [7] },
			REVIVE_ROUTES,
		]);
	});
});
