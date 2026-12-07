import { describe, expect, it } from "bun:test";

import { INTERNAL_REQUEST_HEADER } from "./internal-request";

describe("INTERNAL_REQUEST_HEADER", () => {
	// Landing and API deploy separately; a renamed header silently re-enables
	// the per-IP throttle for every landing render until both sides ship.
	it("keeps its wire value", () => {
		expect(INTERNAL_REQUEST_HEADER).toBe("x-routess-internal");
	});

	// Node lower-cases incoming header names; the API reads req.headers[name].
	it("is lower-case so the API's header lookup finds it", () => {
		expect(INTERNAL_REQUEST_HEADER).toBe(INTERNAL_REQUEST_HEADER.toLowerCase());
	});
});
