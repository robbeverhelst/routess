// Every Feature a Plan or an Entitlement can unlock (CONTEXT.md "Feature",
// ADR 0039). The names are vocabulary and live here so the API, its clients
// and the Pro gates share one list; which Plan includes which Feature is
// policy and stays in the API (`PLAN_FEATURES` in apps/api/src/entitlements).
// Each one names something the hosted app already does; the ADR lists where it
// lives in the code. Things that cannot be enforced server-side (the
// node-network map overlay is public tiles, elevation is computed in the
// browser) are deliberately absent.
export const FEATURES = [
	// POST /generation (RouteGeneration, ADR 0029).
	"route_generation",
	// preferNodeNetworks on POST /generation (ADR 0037).
	"node_network_generation",
	// Saving past the free cap (FREE_SAVED_ROUTE_LIMIT) on POST /routes.
	"unlimited_saved_routes",
	// /collections (ADR 0024).
	"collections",
	// GET /routes/:ref/gpx and the web/CLI GPX downloads.
	"gpx_export",
	// POST /routing/cues (turn-by-turn, ADR 0038).
	"navigation",
	// /auth/tokens, the CLI and agent access (ADR 0022).
	"personal_access_tokens",
] as const;
export type Feature = (typeof FEATURES)[number];
