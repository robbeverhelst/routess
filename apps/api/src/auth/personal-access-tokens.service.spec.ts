import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";

import type { EntityManager, EntityRepository } from "@mikro-orm/core";
import { NotFoundException } from "@nestjs/common";

import type { AppConfig } from "../config/app-config";
import { PersonalAccessToken } from "../entities/personal-access-token.entity";
import { PAT_TOKEN_PREFIX, PersonalAccessTokensService } from "./personal-access-tokens.service";

// PersonalAccessTokensService on an in-memory repository. The database path
// (unique hash, revokedAt filter) runs in the personal-access-tokens
// integration suite.

const PEPPER = "test-pepper";
const hash = (plaintext: string) => createHmac("sha256", PEPPER).update(plaintext).digest("hex");

interface Harness {
	service: PersonalAccessTokensService;
	tokens: PersonalAccessToken[];
	flushes: PersonalAccessToken[];
	touches: Array<{ where: unknown; data: unknown }>;
	findCalls: Array<{ where: unknown; options: unknown }>;
}

function makeService(options: { touchFails?: boolean } = {}): Harness {
	const tokens: PersonalAccessToken[] = [];
	const flushes: PersonalAccessToken[] = [];
	const touches: Array<{ where: unknown; data: unknown }> = [];
	const findCalls: Array<{ where: unknown; options: unknown }> = [];
	let nextId = 1;

	const matches = (token: PersonalAccessToken, where: Record<string, unknown>) =>
		Object.entries(where).every(([key, value]) => {
			const actual = key === "user" ? token.user : (token as unknown as Record<string, unknown>)[key];
			return value === null ? actual == null : actual === value;
		});

	const repository = {
		create: (data: Record<string, unknown>) => {
			const token = Object.assign(new PersonalAccessToken(), data, { id: nextId++, createdAt: new Date() });
			tokens.push(token);
			return token;
		},
		find: async (where: Record<string, unknown>, findOptions: unknown) => {
			findCalls.push({ where, options: findOptions });
			return tokens.filter((t) => matches(t, where));
		},
		findOne: async (where: Record<string, unknown>, findOptions?: unknown) => {
			findCalls.push({ where, options: findOptions });
			return tokens.find((t) => matches(t, where)) ?? null;
		},
	} as unknown as EntityRepository<PersonalAccessToken>;

	const em = {
		persist: (record: PersonalAccessToken) => ({ flush: async () => void flushes.push(record) }),
		fork: () => ({
			nativeUpdate: async (_entity: unknown, where: unknown, data: unknown) => {
				if (options.touchFails) throw new Error("connection lost");
				touches.push({ where, data });
				return 1;
			},
		}),
	} as unknown as EntityManager;

	const config = { auth: { patPepper: PEPPER } } as AppConfig;
	return { service: new PersonalAccessTokensService(repository, em, config), tokens, flushes, touches, findCalls };
}

function seed(harness: Harness, plaintext: string, fields: Partial<PersonalAccessToken> = {}): PersonalAccessToken {
	const token = Object.assign(new PersonalAccessToken(), {
		id: 100 + harness.tokens.length,
		tokenHash: hash(plaintext),
		user: 7,
		label: "agent",
		scope: "read",
		createdAt: new Date("2026-11-01T00:00:00Z"),
		...fields,
	});
	harness.tokens.push(token);
	return token;
}

describe("PersonalAccessTokensService.mint", () => {
	it("returns a prefixed 55-char plaintext once and stores only its peppered HMAC", async () => {
		const harness = makeService();
		const expiresAt = new Date("2027-01-01T00:00:00Z");

		const minted = await harness.service.mint(7, "laptop", "write", expiresAt);

		expect(minted.token).toStartWith(PAT_TOKEN_PREFIX);
		expect(minted.token).toHaveLength(55);
		expect(minted.token.slice(PAT_TOKEN_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const [record] = harness.tokens;
		expect(record.tokenHash).toBe(hash(minted.token));
		expect(record.tokenHash).not.toContain(minted.token);
		expect(record.user as unknown).toBe(7);
		expect(harness.flushes).toEqual([record]);
		expect(minted).toEqual({
			id: record.id,
			label: "laptop",
			scope: "write",
			lastUsedAt: null,
			expiresAt: "2027-01-01T00:00:00.000Z",
			createdAt: record.createdAt.toISOString(),
			token: minted.token,
		});
	});

	it("mints a different token each time", async () => {
		const harness = makeService();
		const a = await harness.service.mint(7, "a", "read", undefined);
		const b = await harness.service.mint(7, "b", "read", undefined);
		expect(a.token).not.toBe(b.token);
		expect(a.expiresAt).toBeNull();
	});
});

describe("PersonalAccessTokensService.list", () => {
	it("lists the user's unrevoked tokens newest first, without hashes", async () => {
		const harness = makeService();
		seed(harness, `${PAT_TOKEN_PREFIX}one`, { lastUsedAt: new Date("2026-12-01T10:00:00Z") });
		seed(harness, `${PAT_TOKEN_PREFIX}two`, { revokedAt: new Date() });
		seed(harness, `${PAT_TOKEN_PREFIX}three`, { user: 8 as never });

		const list = await harness.service.list(7);

		expect(harness.findCalls[0]).toEqual({
			where: { user: 7, revokedAt: null },
			options: { orderBy: { createdAt: "DESC" } },
		});
		expect(list).toEqual([
			{
				id: 100,
				label: "agent",
				scope: "read",
				lastUsedAt: "2026-12-01T10:00:00.000Z",
				expiresAt: null,
				createdAt: "2026-11-01T00:00:00.000Z",
			},
		]);
	});
});

describe("PersonalAccessTokensService.revoke", () => {
	it("stamps revokedAt on the owner's token", async () => {
		const harness = makeService();
		const token = seed(harness, `${PAT_TOKEN_PREFIX}one`);

		await harness.service.revoke(7, token.id);

		expect(token.revokedAt).toBeInstanceOf(Date);
		expect(harness.flushes).toEqual([token]);
	});

	it("404s another user's token", async () => {
		const harness = makeService();
		const token = seed(harness, `${PAT_TOKEN_PREFIX}one`, { user: 8 as never });

		await expect(harness.service.revoke(7, token.id)).rejects.toBeInstanceOf(NotFoundException);
		expect(token.revokedAt).toBeUndefined();
	});

	it("is a no-op for an already revoked token", async () => {
		const harness = makeService();
		const revokedAt = new Date("2026-11-15T00:00:00Z");
		const token = seed(harness, `${PAT_TOKEN_PREFIX}one`, { revokedAt });

		await harness.service.revoke(7, token.id);

		expect(token.revokedAt).toBe(revokedAt);
		expect(harness.flushes).toEqual([]);
	});
});

describe("PersonalAccessTokensService.verifyAndTouch", () => {
	const plaintext = `${PAT_TOKEN_PREFIX}valid`;

	it("rejects a string without the PAT prefix before any lookup", async () => {
		const harness = makeService();
		seed(harness, "valid");

		expect(await harness.service.verifyAndTouch("valid")).toBeNull();
		expect(harness.findCalls).toEqual([]);
	});

	it("looks the token up by hash among unrevoked tokens, with the user populated", async () => {
		const harness = makeService();
		const token = seed(harness, plaintext);

		expect(await harness.service.verifyAndTouch(plaintext)).toBe(token);
		expect(harness.findCalls[0]).toEqual({
			where: { tokenHash: hash(plaintext), revokedAt: null },
			options: { populate: ["user"] },
		});
	});

	it("returns null for an unknown or revoked token", async () => {
		const harness = makeService();
		seed(harness, plaintext, { revokedAt: new Date() });

		expect(await harness.service.verifyAndTouch(plaintext)).toBeNull();
		expect(await harness.service.verifyAndTouch(`${PAT_TOKEN_PREFIX}unknown`)).toBeNull();
	});

	it("returns null for an expired token, without touching it", async () => {
		const harness = makeService();
		seed(harness, plaintext, { expiresAt: new Date(Date.now() - 1000) });

		expect(await harness.service.verifyAndTouch(plaintext)).toBeNull();
		expect(harness.touches).toEqual([]);
	});

	it("accepts a token that has not expired yet", async () => {
		const harness = makeService();
		const token = seed(harness, plaintext, { expiresAt: new Date(Date.now() + 60_000) });

		expect(await harness.service.verifyAndTouch(plaintext)).toBe(token);
	});

	it("touches lastUsedAt on a forked EM when the token was never used", async () => {
		const harness = makeService();
		const token = seed(harness, plaintext);

		await harness.service.verifyAndTouch(plaintext);

		expect(harness.touches).toHaveLength(1);
		expect(harness.touches[0].where).toEqual({ id: token.id });
		expect((harness.touches[0].data as { lastUsedAt: Date }).lastUsedAt).toBeInstanceOf(Date);
		// The direct update leaves the loaded entity alone.
		expect(token.lastUsedAt).toBeUndefined();
		expect(harness.flushes).toEqual([]);
	});

	it("skips the touch within five minutes of the last one", async () => {
		const harness = makeService();
		seed(harness, plaintext, { lastUsedAt: new Date(Date.now() - 4 * 60 * 1000) });

		await harness.service.verifyAndTouch(plaintext);

		expect(harness.touches).toEqual([]);
	});

	it("touches again once the last touch is over five minutes old", async () => {
		const harness = makeService();
		seed(harness, plaintext, { lastUsedAt: new Date(Date.now() - 6 * 60 * 1000) });

		await harness.service.verifyAndTouch(plaintext);

		expect(harness.touches).toHaveLength(1);
	});

	it("still authenticates when the touch fails", async () => {
		const harness = makeService({ touchFails: true });
		const token = seed(harness, plaintext);

		expect(await harness.service.verifyAndTouch(plaintext)).toBe(token);
	});
});
