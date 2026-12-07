import type { RouteVisibility } from "@routess/core";

import { apiGet, apiGetPage } from "./api";

export interface PublicRoute {
	id: number;
	name: string;
	description?: string;
	activity?: "run" | "cycle" | "walk";
	visibility: RouteVisibility;
	tags: string[];
	waypoints: Array<{ coord: [number, number] }>;
	geometry?: [number, number][];
	distance?: number;
	duration?: number;
	elevationGain?: number;
	updatedAt: string;
	// Unguessable handle for share links; unlisted routes are only reachable
	// anonymously via this token (numeric ids are public-only). Absent on a
	// public Route read by id (the API's stranger shape).
	shareToken?: string;
	user?: { name: string; handle: string };
	// Set when the route was forked from an ExternalRoute (ADR 0035).
	forkedFrom?: { externalRouteId: number; license?: string; attribution?: string } | null;
}

export interface PublicRouteSummary {
	id: number;
	name: string;
	distance?: number;
	updatedAt: string;
	// Canonical public-page slug: '{slug}-{id}' for user Routes, '{slug}-x{id}'
	// for ExternalRoutes (ADR 0025 amendment).
	slugId: string;
}

// `ref` is a numeric route id (public routes) or a 32-hex share token (unlisted).
// Visibility tier: a route flipped back to private must drop off the public
// page within the VisibilityPropagation bound (CONTEXT.md, ADR 0032).
export async function fetchPublicRoute(ref: number | string): Promise<PublicRoute | null> {
	return apiGet<PublicRoute>(`/api/v1/routes/${encodeURIComponent(String(ref))}`, {
		freshness: "visibility",
		label: "Route fetch",
		onMissing: "null",
	});
}

export interface PublicExternalRoute {
	id: number;
	slugId: string;
	name: string;
	description?: string;
	activity?: "run" | "cycle" | "walk";
	tags: string[];
	geometry: [number, number][];
	distance?: number;
	duration?: number;
	elevationGain?: number | null;
	source: { key: string; name: string; license: string; attribution: string; url: string };
	kind: "external";
	updatedAt: string;
}

// ExternalRoutes are immutable between weekly seed refreshes (ADR 0035), so a
// longer revalidation window than user routes is safe.
export async function fetchExternalRoute(externalId: number): Promise<PublicExternalRoute | null> {
	return apiGet<PublicExternalRoute>(`/api/v1/external-routes/${externalId}`, {
		freshness: "seed",
		label: "External route fetch",
		onMissing: "null",
	});
}

// Full Indexable corpus for the sitemap, paged through X-Total-Count.
// Every page is cached on the sitemap tier (lib/api.ts).
//
// Fails loudly instead of returning what it managed to collect: a short sitemap
// tells search engines the missing routes are gone, which is far worse than a
// 5xx they will simply retry (docs/agents/seo.md).
const SITEMAP_PAGE_LIMIT = 200;
// Ceiling so a mis-reported X-Total-Count can never spin. Far above the real
// corpus; reaching it is a bug, not a big sitemap.
const SITEMAP_MAX_PAGES = 500;

export async function fetchIndexablePublicRoutes(): Promise<PublicRouteSummary[]> {
	const out: PublicRouteSummary[] = [];
	for (let page = 0; page < SITEMAP_MAX_PAGES; page++) {
		const offset = page * SITEMAP_PAGE_LIMIT;
		const { items, total } = await apiGetPage<PublicRouteSummary[]>(
			`/api/v1/routes/public?limit=${SITEMAP_PAGE_LIMIT}&offset=${offset}`,
			{ freshness: "sitemap", label: `Indexable route page at offset ${offset}` },
		);
		out.push(...items);
		if (items.length === 0 || out.length >= (total ?? out.length)) return out;
	}
	throw new Error(`Indexable route sitemap exceeded ${SITEMAP_MAX_PAGES} pages; refusing to serve a truncated sitemap`);
}
