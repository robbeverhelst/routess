import { describe, expect, it } from "bun:test";

import { PRO_GATED_FEATURES } from "@routess/core";

import { FEATURES, PLAN_FEATURES } from "../../../src/entitlements/features";

// The Feature names live in core; the Plan matrix lives here. Until
// PRO_GATED_FEATURES can be derived from PLAN_FEATURES, this keeps the two
// from drifting (deepening report 2026-12, #135 "one list").
describe("PLAN_FEATURES", () => {
	it("gives Pro every Feature", () => {
		expect([...PLAN_FEATURES.pro].sort()).toEqual([...FEATURES].sort());
	});

	it("Pro-gates exactly the Features free does not include", () => {
		const notFree = FEATURES.filter((feature) => !PLAN_FEATURES.free.includes(feature));
		expect(notFree.sort()).toEqual([...PRO_GATED_FEATURES].sort());
	});
});
