import type { RouteVisibility } from "../types";
import { isRouteIndexable } from "./indexability";
import { buildExternalRouteSlugId, buildRouteSlugId } from "./slug";

// The public-reference policy over the slug helpers (ADR 0025, ADR 0027):
// which ref a stranger's link carries, and whether that page may be indexed.
// Every app that builds a Route link calls this instead of re-deriving it.

export interface LinkableRoute {
	id: number;
	name: string;
	visibility: RouteVisibility;
	// Absent when the API served the stranger shape of a Route read by id;
	// that only happens for public Routes, whose link never needs it.
	shareToken?: string | null;
	distance?: number | null;
	description?: string | null;
	tags?: readonly string[] | null;
}

export interface LinkableExternalRoute {
	id: number;
	name: string;
	distance?: number | null;
	description?: string | null;
	tags?: readonly string[] | null;
}

export interface PublicRouteLink {
	ref: number | string;
	slugId: string;
	indexable: boolean;
}

/**
 * The link a stranger may follow, or null for a private Route (and for an
 * unlisted one whose share token the caller was not given).
 * - public: ref is the id (canonical, SEO-friendly); indexable when the
 *   quality gate (`isRouteIndexable`) passes.
 * - unlisted: ref is the shareToken (ids are enumerable, so an id link would
 *   defeat "only people with the link"); never indexable.
 */
export function publicRouteLink(route: LinkableRoute): PublicRouteLink | null {
	switch (route.visibility) {
		case "public":
			return {
				ref: route.id,
				slugId: buildRouteSlugId(route.name, route.id),
				indexable: isRouteIndexable(route),
			};
		case "unlisted":
			if (!route.shareToken) return null;
			return {
				ref: route.shareToken,
				slugId: buildRouteSlugId(route.name, route.shareToken),
				indexable: false,
			};
		case "private":
			return null;
	}
}

/**
 * The link for a seeded ExternalRoute (ADR 0035). ExternalRoutes are always
 * public; the `-x{id}` tail keeps them apart from user Routes, and the quality
 * gate alone decides indexability.
 */
export function externalRouteLink(route: LinkableExternalRoute): PublicRouteLink {
	return {
		ref: `x${route.id}`,
		slugId: buildExternalRouteSlugId(route.name, route.id),
		indexable: isRouteIndexable({ ...route, visibility: "public" }),
	};
}
