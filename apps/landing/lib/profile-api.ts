import type { RouteActivity } from "@routess/core";

import { apiGet } from "./api";

// Server-side profile fetches for the /u/{handle} pages and the sitemap.

export interface PublicProfileRoute {
	id: number;
	// Canonical /r/{slugId} path segment, server-computed.
	slugId: string;
	name: string;
	activity?: RouteActivity | null;
	distance?: number | null;
	elevationGain?: number | null;
	publishedAt?: string | null;
	tags: string[];
}

export interface PublicProfile {
	handle: string;
	name: string;
	avatar?: string | null;
	stats: {
		publicRoutes: number;
		totalDistance: number;
		totalElevationGain: number;
		followers: number;
		following: number;
	};
	isIndexable: boolean;
	routes: PublicProfileRoute[];
}

// Visibility tier: a Route flipped back to private must drop off the profile
// page within the VisibilityPropagation bound (CONTEXT.md, ADR 0032).
export async function fetchPublicProfile(handle: string): Promise<PublicProfile | null> {
	return apiGet<PublicProfile>(`/api/v1/profiles/${encodeURIComponent(handle)}`, {
		freshness: "visibility",
		label: "Profile fetch",
		onMissing: "null",
	});
}

export interface IndexableProfile {
	handle: string;
	updatedAt: string;
}

// Indexable Profiles for the sitemap (the API applies the >= 3 Indexable
// routes gate). A failed fetch answers [] (an empty profiles sitemap), unlike
// the route sitemap, which throws. Kept as it was when lib/api.ts arrived.
export async function fetchIndexableProfiles(): Promise<IndexableProfile[]> {
	return apiGet<IndexableProfile[]>("/api/v1/profiles", {
		freshness: "sitemap",
		label: "Indexable profiles fetch",
		orElse: [],
	});
}
