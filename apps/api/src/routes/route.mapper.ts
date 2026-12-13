import { wrap } from "@mikro-orm/core";
import { buildRouteSlugId, downsampleCoordinates, publicRouteLink } from "@routess/core";

import type { Route } from "../entities/route.entity";
import type { User } from "../entities/user.entity";
import type { ProfileRouteDto } from "../profiles/dto/profile-response.dto";
import { toPublicUserDto } from "../users/user.mapper";
import { PUBLIC_SUMMARY_GEOMETRY_MAX_POINTS, type PublicRouteSummaryDto } from "./dto/public-route-summary.dto";
import type { RouteResponseDto } from "./dto/route-response.dto";
import type { Viewer } from "./route-access";

// Routes can be served to non-owners (public/unlisted), so the embedded
// owner is the PII-free public shape. The Handle is part of that shape by
// design: it is the Profile's public address (CONTEXT.md "Handle").
type SerializableUser = Pick<User, "id" | "name" | "handle" | "avatar">;

export interface RouteResponseOptions {
	// The viewer reached the Route through its share token, so echoing the
	// token back leaks nothing (landing and the SPA build the unlisted
	// canonical link from it).
	viaShareToken?: boolean;
}

// Viewer-aware (ADR 0027): the owner's shape is the only one carrying the
// owner-only fields. A stranger never gets `favourite`, and gets `shareToken`
// only when they already hold it; a public Route read by id (or listed, or a
// member of someone else's Collection) does not hand out the link that would
// keep working after the owner flips it to unlisted.
export function toRouteResponseDto(
	route: Route,
	viewer: Viewer,
	analyticsSalt: string,
	options: RouteResponseOptions = {},
): RouteResponseDto {
	const serializedUser = wrap(route.user).toJSON() as SerializableUser;
	const isOwner = viewer !== null && viewer.id === route.user.id;
	return {
		id: route.id,
		name: route.name,
		description: route.description,
		activity: route.activity,
		visibility: route.visibility,
		tags: route.tags,
		...(isOwner ? { favourite: route.favourite } : {}),
		waypoints: route.waypoints,
		geometry: route.geometry,
		distance: route.distance,
		duration: route.duration,
		elevationGain: route.elevationGain,
		startAddress: route.startAddress,
		endAddress: route.endAddress,
		placeCity: route.placeCity,
		placeRegion: route.placeRegion,
		placeCountryCode: route.placeCountryCode,
		routingPreferences: route.routingPreferences ?? null,
		surfaceComposition: route.surfaceComposition ?? null,
		provenance: route.provenance,
		forkedFrom:
			route.forkedFromExternalRouteId != null
				? {
						externalRouteId: route.forkedFromExternalRouteId,
						license: route.sourceLicense,
						attribution: route.sourceAttribution,
					}
				: null,
		...(isOwner || options.viaShareToken ? { shareToken: route.shareToken } : {}),
		user: toPublicUserDto(serializedUser, analyticsSalt),
		createdAt: route.createdAt.toISOString(),
		updatedAt: route.updatedAt.toISOString(),
	};
}

// The public listing surfaces load a column projection rather than the whole
// entity (#354), so this asks for exactly what it reads. A full Route still
// satisfies it.
export type RouteSummarySource = Pick<
	Route,
	| "id"
	| "name"
	| "distance"
	| "updatedAt"
	| "activity"
	| "elevationGain"
	| "tags"
	| "publishedAt"
	| "placeCity"
	| "placeRegion"
	| "placeCountryCode"
	| "geometry"
> & { user: SerializableUser };

export function toPublicRouteSummaryDto(
	route: RouteSummarySource,
	analyticsSalt: string,
	options: { includeGeometry: boolean },
): PublicRouteSummaryDto {
	const serializedUser = wrap(route.user).toJSON() as SerializableUser;
	return {
		id: route.id,
		name: route.name,
		distance: route.distance,
		updatedAt: route.updatedAt.toISOString(),
		// Listing only ever serves public routes, so the id form is correct.
		slugId: buildRouteSlugId(route.name, route.id),
		activity: route.activity,
		elevationGain: route.elevationGain ?? undefined,
		tags: route.tags,
		publishedAt: route.publishedAt?.toISOString(),
		placeCity: route.placeCity,
		placeRegion: route.placeRegion,
		placeCountryCode: route.placeCountryCode,
		geometry:
			options.includeGeometry && route.geometry?.length
				? downsampleCoordinates(route.geometry, PUBLIC_SUMMARY_GEOMETRY_MAX_POINTS)
				: undefined,
		user: toPublicUserDto(serializedUser, analyticsSalt),
	};
}

// The compact Route card on Profiles, the Feed and RouteShares. It carries
// the canonical link (ADR 0025) instead of the share token itself.
export function toProfileRouteDto(route: Route): ProfileRouteDto {
	return {
		id: route.id,
		// Callers only pass public or unlisted Routes; a private one falls back
		// to the token form, which the API refuses to serve.
		slugId: publicRouteLink(route)?.slugId ?? buildRouteSlugId(route.name, route.shareToken),
		name: route.name,
		activity: route.activity ?? null,
		distance: route.distance ?? null,
		duration: route.duration ?? null,
		elevationGain: route.elevationGain ?? null,
		publishedAt: route.publishedAt ? route.publishedAt.toISOString() : null,
		tags: route.tags,
	};
}
