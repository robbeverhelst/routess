import { describe, expect, it } from "bun:test";

import { FEATURES } from "./features";
import { PRO_GATE_MESSAGES, PRO_GATED_FEATURES } from "./pro-gates";

// Guard for the one Feature list (deepening report 2026-12, next-seven #8):
// the Pro gates name a subset of FEATURES, never a Feature of their own.
describe("FEATURES", () => {
	it("has no duplicates", () => {
		expect(new Set(FEATURES).size).toBe(FEATURES.length);
	});

	it("contains every Pro-gated Feature", () => {
		for (const feature of PRO_GATED_FEATURES) expect(FEATURES).toContain(feature);
	});

	it("has a gate message for exactly the Pro-gated Features", () => {
		expect(Object.keys(PRO_GATE_MESSAGES).sort()).toEqual([...PRO_GATED_FEATURES].sort());
	});
});
