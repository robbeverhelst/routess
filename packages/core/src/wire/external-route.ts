import type { RouteActivity } from "../types";

// Attribution for a seeded ExternalRoute (ADR 0035): the creator-on-the-map.
// Present only on open-data routes; user Routes carry their owner instead.
export interface RouteSourceWire {
	// SeedSource key, e.g. "eurovelo".
	key: string;
	name: string;
	// SPDX-ish license id, e.g. "ODbL-1.0".
	license: string;
	attribution: string;
	// Dataset or homepage the attribution links to.
	url: string;
}

// GET /api/v1/external-routes/:id, the detail behind a seeded ExternalRoute
// page (/r/{slug}-x{id}, ADR 0035). No owner, Waypoints, visibility or share
// token; it carries source attribution instead, and `kind: "external"` lets
// callers branch.
export interface ExternalRouteWire {
	id: number;
	// Public route page slug-id, '-x{id}' form.
	slugId: string;
	name: string;
	description?: string;
	activity?: RouteActivity;
	tags: string[];
	// Full RoutePath as [lng, lat] pairs.
	geometry: [number, number][];
	// Meters.
	distance?: number;
	// Seconds.
	duration?: number;
	// Meters; the column is nullable, so a seed without elevation sends null.
	elevationGain?: number | null;
	placeCity?: string;
	placeRegion?: string;
	placeCountryCode?: string;
	source: RouteSourceWire;
	kind: "external";
	updatedAt: string;
}
