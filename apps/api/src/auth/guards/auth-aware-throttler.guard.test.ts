import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import type { ExecutionContext } from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import type { ThrottlerModuleOptions, ThrottlerStorage } from "@nestjs/throttler";

import { AuthAwareThrottlerGuard, isInternalRequest } from "./auth-aware-throttler.guard";

// Exposes the two overridden hooks; the rest of ThrottlerGuard is Nest's.
class TestGuard extends AuthAwareThrottlerGuard {
	tracker(req: Record<string, unknown>) {
		return this.getTracker(req);
	}
	skip(context: ExecutionContext) {
		return this.shouldSkip(context);
	}
}

const guard = new TestGuard({ throttlers: [] } as ThrottlerModuleOptions, {} as ThrottlerStorage, {} as Reflector);

const contextFor = (headers?: Record<string, unknown>) =>
	({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as unknown as ExecutionContext;

const PAT = "routess_pat_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

describe("isInternalRequest", () => {
	test("only the exact configured key skips the throttle", () => {
		expect(isInternalRequest("k3y", "k3y")).toBe(true);
		expect(isInternalRequest("k3y-", "k3y")).toBe(false);
		expect(isInternalRequest("nope", "k3y")).toBe(false);
		expect(isInternalRequest(undefined, "k3y")).toBe(false);
	});

	test("no key configured: nothing skips, not even an empty header", () => {
		expect(isInternalRequest("", undefined)).toBe(false);
		expect(isInternalRequest("", "")).toBe(false);
	});
});

describe("AuthAwareThrottlerGuard.getTracker", () => {
	test("buckets a PAT bearer by a 16-hex SHA-256 fingerprint, never the plaintext", async () => {
		const tracker = await guard.tracker({ ip: "203.0.113.7", headers: { authorization: `Bearer ${PAT}` } });
		expect(tracker).toBe(`pat:${fingerprint(PAT)}`);
		expect(tracker).toMatch(/^pat:[0-9a-f]{16}$/);
		expect(tracker).not.toContain(PAT);
	});

	test("gives different tokens from one IP different buckets", async () => {
		const other = `${PAT.slice(0, -1)}H`;
		const a = await guard.tracker({ ip: "203.0.113.7", headers: { authorization: `Bearer ${PAT}` } });
		const b = await guard.tracker({ ip: "203.0.113.7", headers: { authorization: `Bearer ${other}` } });
		expect(a).not.toBe(b);
	});

	test("falls back to the IP for anything that is not a PAT bearer", async () => {
		const cases: Array<Record<string, unknown> | undefined> = [
			undefined,
			{},
			{ authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.session.jwt" },
			{ authorization: PAT },
			{ authorization: `bearer ${PAT}` },
			{ authorization: `Basic ${PAT}` },
			{ authorization: [`Bearer ${PAT}`] },
		];
		for (const headers of cases) {
			expect(await guard.tracker({ ip: "203.0.113.7", headers })).toBe("203.0.113.7");
		}
	});
});

describe("AuthAwareThrottlerGuard.shouldSkip", () => {
	const originalKey = process.env.INTERNAL_KEY;
	afterEach(() => {
		if (originalKey === undefined) delete process.env.INTERNAL_KEY;
		else process.env.INTERNAL_KEY = originalKey;
	});

	test("skips a request carrying the deployment's INTERNAL_KEY", async () => {
		process.env.INTERNAL_KEY = "internal-secret";
		expect(await guard.skip(contextFor({ "x-routess-internal": "internal-secret" }))).toBe(true);
	});

	test("throttles a wrong or missing internal header", async () => {
		process.env.INTERNAL_KEY = "internal-secret";
		expect(await guard.skip(contextFor({ "x-routess-internal": "guess" }))).toBe(false);
		expect(await guard.skip(contextFor({}))).toBe(false);
		expect(await guard.skip(contextFor(undefined))).toBe(false);
	});

	test("throttles everything when INTERNAL_KEY is unset, empty header included", async () => {
		delete process.env.INTERNAL_KEY;
		expect(await guard.skip(contextFor({ "x-routess-internal": "" }))).toBe(false);
		expect(await guard.skip(contextFor({ "x-routess-internal": "internal-secret" }))).toBe(false);
	});
});
