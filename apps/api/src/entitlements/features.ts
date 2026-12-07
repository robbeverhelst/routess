import { type Feature, FEATURES } from "@routess/core";

import type { UserPlan } from "../entities/user.entity";

// The Feature names are vocabulary and live in core next to the Pro gates
// (CONTEXT.md "Feature", ADR 0039); which Plan includes which Feature is
// policy and lives here.
export { type Feature, FEATURES } from "@routess/core";

export type PlanFeatureMatrix = Readonly<Record<UserPlan, readonly Feature[]>>;

// What each Plan includes (ADR 0039, decided 2026-10-13). Free keeps route
// generation at the free quota, GPX export and saving up to
// FREE_SAVED_ROUTE_LIMIT Routes; everything else is Pro. With billing off
// can() ignores this and unlocks everything.
export const PLAN_FEATURES: PlanFeatureMatrix = {
	free: ["route_generation", "gpx_export"],
	pro: FEATURES,
};
