import type { HubActivity } from "@/lib/hubs";

import { apiGet } from "./api";

export interface RegionalHub {
	slug: string;
	city: string;
	region?: string;
	countryCode?: string;
	activity: HubActivity;
	indexableCount: number;
	lastModified: string;
}

export interface HubRouteSummary {
	id: number;
	name: string;
	distance?: number;
	elevationGain?: number;
	updatedAt: string;
	slugId: string;
	tags?: string[];
	source?: { key: string; name: string; attribution: string };
	user?: { name: string; handle: string };
}

// Places clearing the RegionalHub threshold (the API applies the gate). One
// fetch serves the hub pages and the hub sitemap segment via Next's cache.
// A failed fetch answers [], so the hub page answers notFound(). Kept as it
// was when lib/api.ts arrived.
export async function fetchHubs(activity: HubActivity): Promise<RegionalHub[]> {
	return apiGet<RegionalHub[]>(`/api/v1/places/hubs?activity=${activity}`, {
		freshness: "hub",
		label: "Hubs fetch",
		orElse: [],
	});
}

export async function fetchHub(activity: HubActivity, slug: string): Promise<RegionalHub | null> {
	const hubs = await fetchHubs(activity);
	return hubs.find((hub) => hub.slug === slug) ?? null;
}

// The hub's Indexable Routes: Route + ExternalRoute, unioned by the API at
// read time (ADR 0035), each carrying its canonical slugId.
export async function fetchHubRoutes(city: string, activity: HubActivity): Promise<HubRouteSummary[]> {
	const query = new URLSearchParams({ gate: "indexable", activity, placeCity: city, limit: "100" });
	return apiGet<HubRouteSummary[]>(`/api/v1/routes/public?${query.toString()}`, {
		freshness: "hub",
		label: "Hub routes fetch",
		orElse: [],
	});
}
