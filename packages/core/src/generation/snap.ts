import { bucketFromValhallaSurface, bucketMatchesPreference } from "../routing/surface";
import type { SurfaceType } from "../routing/types";
import type { Coordinate } from "../types";
import { haversineDistance } from "../utils/geospatial";
import { loopRadiusKm } from "./fan";
import type { CandidatePlan } from "./types";

// The snap stage (ADR-0029): one batched locate validates the start, the end
// and every via; vias in fields, water or off-network get their candidate
// dropped or moved to the correlated road position (the dead-end-spur fix).
// Pure: the caller runs the locate and hands the results back in.

/** One edge a point can snap onto, as the routing engine's locate reports it. */
export interface SnapEdge {
	coordinate: Coordinate;
	distanceM?: number;
	/** Connected network through the edge (min of inbound and outbound). */
	reach: number;
	use?: string;
	surface?: string;
}

/** One point to locate; `radiusM` widens the search for the surface nudge. */
export interface SnapLocatePoint {
	lat: number;
	lon: number;
	radiusM?: number;
}

/** A start that snaps further than this is effectively somewhere else. */
export const MAX_START_SNAP_KM = 0.5;

// A via snapped onto one of these is a guaranteed silly detour (driveways,
// parking aisles); skip such edges when a better candidate edge exists.
export const BAD_EDGE_USES: ReadonlySet<string> = new Set([
	"driveway",
	"parking_aisle",
	"parking",
	"alley",
	"emergency_access",
	"drive_through",
]);

// Reach = how much network is connected through the edge (capped at 50 by
// /locate). Tiny values mean a dead-end pocket; the loop would spur in and
// straight back out.
export const MIN_EDGE_REACH = 10;

// How far around a via /locate searches for an edge on the preferred surface
// (the surface nudge). Within the via snap allowance, which is ≥500m.
export const SURFACE_NUDGE_RADIUS_M = 500;

/** The edge a point should snap onto, or null when there is none. */
export function pickViaEdge(edges: SnapEdge[] | undefined, pref: SurfaceType): SnapEdge | null {
	const usable = edges ?? [];
	if (usable.length === 0) return null;
	const preferred = usable.filter((e) => !BAD_EDGE_USES.has(e.use ?? "") && e.reach >= MIN_EDGE_REACH);
	let pool = preferred.length > 0 ? preferred : usable;
	// The surface nudge: with a strict preference, a farther edge on the right
	// surface beats the nearest one on the wrong surface; the via then drags
	// the whole loop onto that network (Valhalla never detours for surface on
	// its own; vias are the only lever that can).
	if (pref !== "mixed") {
		const matching = pool.filter((e) => {
			const surface = e.surface;
			return typeof surface === "string" && bucketMatchesPreference(bucketFromValhallaSurface(surface), pref);
		});
		if (matching.length > 0) pool = matching;
	}
	// Among acceptable edges, nearest to the requested point wins.
	return pool.reduce((best, e) => ((e.distanceM ?? Infinity) < (best.distanceM ?? Infinity) ? e : best));
}

/**
 * The batched locate request for a set of plans: start, then end (a-to-b),
 * then every via in plan order. A strict surface preference widens the via
 * search so locate returns every edge within the nudge radius, not just the
 * nearest; pickViaEdge then snaps onto the preferred surface when one is in
 * range. Start and end never widen: the user picked them deliberately.
 */
export function snapLocatePoints(
	start: Coordinate,
	plans: CandidatePlan[],
	surfacePreference: SurfaceType,
	end?: Coordinate,
): SnapLocatePoint[] {
	const viaRadius = surfacePreference === "mixed" ? undefined : SURFACE_NUDGE_RADIUS_M;
	return [
		{ lat: start[1], lon: start[0] },
		...(end ? [{ lat: end[1], lon: end[0] }] : []),
		...plans.flatMap((plan) =>
			plan.viaPoints.map(([lon, lat]) => (viaRadius ? { lat, lon, radiusM: viaRadius } : { lat, lon })),
		),
	];
}

export interface SnapPolicy {
	start: Coordinate;
	end?: Coordinate;
	targetDistanceKm: number;
	surfacePreference: SurfaceType;
}

export type SnapResult = { plans: CandidatePlan[] } | { failure: "start_not_routable" | "end_not_routable" };

/**
 * Apply one locate's results (in snapLocatePoints order) to the plans. A
 * start or end that cannot snap fails the generation; a plan with any via
 * that cannot snap is dropped.
 */
export function snapPlans(
	plans: CandidatePlan[],
	located: ({ edges: SnapEdge[] } | undefined)[],
	policy: SnapPolicy,
): SnapResult {
	const { start, end, targetDistanceKm, surfacePreference } = policy;
	const snappedCoord = (result: { edges: SnapEdge[] } | undefined, pref: SurfaceType): Coordinate | null =>
		pickViaEdge(result?.edges, pref)?.coordinate ?? null;

	// /locate snaps generously (a point in open water correlates to a road
	// kilometers away), so presence of an edge is not enough: a snap that
	// moved the point too far would silently distort the loop instead of
	// failing honestly. Vias may drift up to half the loop radius; the
	// start barely at all (the user picked it deliberately).
	const radius = loopRadiusKm(targetDistanceKm);
	const maxViaSnapKm = Math.max(0.5, radius / 2);

	// Start and end never surface-nudge: the user picked them deliberately.
	const snappedStart = snappedCoord(located[0], "mixed");
	if (!snappedStart || haversineDistance(start, snappedStart) > MAX_START_SNAP_KM) {
		return { failure: "start_not_routable" };
	}
	if (end) {
		const snappedEnd = snappedCoord(located[1], "mixed");
		if (!snappedEnd || haversineDistance(end, snappedEnd) > MAX_START_SNAP_KM) {
			return { failure: "end_not_routable" };
		}
	}

	const snapped: CandidatePlan[] = [];
	let cursor = end ? 2 : 1;
	for (const plan of plans) {
		const vias: Coordinate[] = [];
		let viable = true;
		for (let i = 0; i < plan.viaPoints.length; i++) {
			const coord = snappedCoord(located[cursor + i], surfacePreference);
			if (!coord || haversineDistance(plan.viaPoints[i], coord) > maxViaSnapKm) {
				viable = false;
				break;
			}
			vias.push(coord);
		}
		cursor += plan.viaPoints.length;
		// viaAnchors indexes stay aligned: locate snapping moves coordinates
		// but never reorders or drops individual vias within a viable plan.
		if (viable) snapped.push({ bearingDeg: plan.bearingDeg, viaPoints: vias, viaAnchors: plan.viaAnchors });
	}
	return { plans: snapped };
}

/**
 * How close a surface-anchored plan's bearing may sit to one the user has
 * already seen before it counts as the same loop. The fan and the surface
 * wave's bearing probe exclude by exact bearing instead (see fan.ts).
 */
export const ANCHORED_BEARING_TOLERANCE_DEG = 10;

/** A regenerated anchored candidate would rebuild near the same bearing; skip it. */
export function bearingAlreadySeen(
	bearingDeg: number,
	seenBearings: number[] | undefined,
	toleranceDeg: number = ANCHORED_BEARING_TOLERANCE_DEG,
): boolean {
	const delta = (a: number, b: number) => {
		const d = Math.abs(a - b) % 360;
		return d > 180 ? 360 - d : d;
	};
	return (seenBearings ?? []).some((seen) => delta(bearingDeg, seen) < toleranceDeg);
}
