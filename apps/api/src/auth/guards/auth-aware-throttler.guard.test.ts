import { describe, expect, test } from "bun:test";

import { isInternalRequest } from "./auth-aware-throttler.guard";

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
