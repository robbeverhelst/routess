import type { SurfaceComposition } from "../routing/surface";
import type { Provenance, RoutingPreferences } from "../routing/types";
import type { RouteActivity, RouteVisibility, Waypoint } from "../types";

// The owner embedded in a Route or Collection, which other people (anonymous
// visitors on public and unlisted pages included) can see. Deliberately
// PII-free; the Handle is public by design (the Profile's address).
export interface PublicUserWire {
	id: number;
	name: string;
	handle: string;
	avatar?: string;
	// Pseudonymous identifier for ProductEvent tracking (ADR 0020).
	idHash: string;
}

// Set for Provenance external-fork: the ExternalRoute the geometry came from
// and the license and attribution it inherited (ADR 0035).
export interface RouteForkWire {
	externalRouteId: number;
	license?: string;
	attribution?: string;
}

// A Route as GET/POST/PATCH /api/v1/routes return it.
export interface RouteWire {
	id: number;
	name: string;
	description?: string;
	activity?: RouteActivity;
	visibility: RouteVisibility;
	tags: string[];
	// Whether the owner marked the Route as a favourite. Owner only: absent on
	// a Route served to anyone else (ADR 0027).
	favourite?: boolean;
	waypoints: Waypoint[];
	// Routed RoutePath as [lng, lat] pairs.
	geometry?: [number, number][];
	// Meters.
	distance?: number;
	// Seconds.
	duration?: number;
	// Meters; null when it is not known.
	elevationGain?: number | null;
	startAddress?: string;
	endAddress?: string;
	// Derived Place: server-derived from the RoutePath start, never user-edited.
	placeCity?: string;
	placeRegion?: string;
	placeCountryCode?: string;
	// Inputs that produced the geometry; null for legacy and GPX-imported Routes.
	routingPreferences?: RoutingPreferences | null;
	// SurfaceBuckets along the RoutePath, derived at save (ADR 0032); null while
	// derivation is pending.
	surfaceComposition?: SurfaceComposition | null;
	provenance: Provenance;
	forkedFrom?: RouteForkWire | null;
	// Unguessable 32-hex handle for share links. Unlisted Routes are only
	// reachable anonymously through it (numeric ids are public-only).
	// Present for the owner and for a Route read by its token; absent for
	// anyone else, so a public Route's link can't outlive a flip to unlisted.
	shareToken?: string;
	user: PublicUserWire;
	createdAt: string;
	updatedAt: string;
}
