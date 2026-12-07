import type { SurfaceType } from "../routing/types";
import type { Coordinate } from "../types";
import { decodePolyline6, encodePolyline6 } from "../utils";
import { anchoredViaFraction, injectRequiredAnchors, snapViasToAnchors } from "./anchors";
import { corridorSanity } from "./corridor";
import { refinePlanForDistance } from "./fan";
import { bikeNetworkFraction, scoreCandidate, surfaceMeters } from "./scoring";
import { isLowQuality } from "./selection";
import { repairSpurVias } from "./spur";
import type { CandidateEdge, CandidatePlan, GenerationAnchor, RoutedCandidate, ScoredCandidate } from "./types";

// The per-candidate lifecycle (ADR-0029): route → refine for distance →
// re-apply anchors → trace → score → repair spur vias → re-route and
// re-score → keep the better one. Pure apart from the RoutingPort it drives;
// the API's Adapter owns the engine protocol and the costing.

/** One routed leg as the engine returns it. */
export interface RouteLeg {
	/** Polyline6-encoded leg shape. */
	shape?: string;
	lengthKm: number;
	timeS: number;
}

/**
 * What the generation pipeline needs from a routing engine. One Adapter per
 * generation, bound to that generation's costing.
 */
export interface RoutingPort {
	/**
	 * Route start → vias → end, with the vias passed `through` (no U-turn at
	 * them). Resolves null when the engine finds no path.
	 */
	route(start: Coordinate, vias: Coordinate[], end: Coordinate): Promise<RouteLeg[] | null>;
	/** The map-matched edges along a shape this engine produced. */
	traceEdges(shape: string): Promise<CandidateEdge[]>;
}

/**
 * The anchors stage state for one generation (ADR-0037). `pool` attracts
 * vias; `required` is injected into every candidate; `networkFitMode` says
 * how NetworkFit is measured (cycle: network edges; walk/run: anchored vias;
 * null: knooppunt mode inactive, score and response omit NetworkFit).
 */
export interface AnchorContext {
	pool: GenerationAnchor[];
	required: GenerationAnchor[];
	snapRadiusKm: number;
	networkFitMode: "bike-edges" | "anchored-vias" | null;
}

export const INACTIVE_ANCHORS: AnchorContext = { pool: [], required: [], snapRadiusKm: 0, networkFitMode: null };

/** Apply the anchors stage to one geometric plan. */
export function applyAnchors(plan: CandidatePlan, ctx: AnchorContext, start: Coordinate): CandidatePlan {
	let result = ctx.pool.length > 0 ? snapViasToAnchors(plan, ctx.pool, ctx.snapRadiusKm) : plan;
	if (ctx.required.length > 0) result = injectRequiredAnchors(result, ctx.required, start);
	return result;
}

/** A routed path: the stitched legs of one route call. */
export interface RoutedPath {
	geometry: Coordinate[];
	/** Polyline6 of the whole path. */
	shape: string;
	distanceKm: number;
	durationSeconds: number;
}

/**
 * Stitch a route's legs into one path (dropping each joint's duplicate
 * point). Null when the path is too short to be a candidate.
 */
export function stitchLegs(legs: RouteLeg[]): RoutedPath | null {
	let distanceKm = 0;
	let durationSeconds = 0;
	const geometry: Coordinate[] = [];
	for (const leg of legs) {
		distanceKm += leg.lengthKm;
		durationSeconds += leg.timeS;
		if (typeof leg.shape !== "string") continue;
		const coords = decodePolyline6(leg.shape);
		if (geometry.length === 0) geometry.push(...coords);
		else geometry.push(...coords.slice(1));
	}
	if (geometry.length < 4) return null;

	const shape = legs.length === 1 && typeof legs[0].shape === "string" ? legs[0].shape : encodePolyline6(geometry);
	return { geometry, shape, distanceKm, durationSeconds };
}

/** A scored GenerationCandidate plus the polyline the response carries. */
export type TracedCandidate = ScoredCandidate & { shape: string };

export interface LifecycleContext {
	start: Coordinate;
	/** A-to-b destination; loops end where they start. */
	end?: Coordinate;
	targetDistanceKm: number;
	surfacePreference: SurfaceType;
	anchors: AnchorContext;
	/** The loop fan's ring-rescale refinement; off for corridor and wave plans. */
	refineDistance: boolean;
}

async function routePlan(plan: CandidatePlan, port: RoutingPort, ctx: LifecycleContext): Promise<RoutedPath | null> {
	const legs = await port.route(ctx.start, plan.viaPoints, ctx.end ?? ctx.start);
	return legs ? stitchLegs(legs) : null;
}

async function scoreRouted(
	plan: CandidatePlan,
	routed: RoutedPath,
	port: RoutingPort,
	ctx: LifecycleContext,
): Promise<TracedCandidate> {
	const edges = await port.traceEdges(routed.shape);
	const candidate: RoutedCandidate = {
		plan,
		geometry: routed.geometry,
		distanceKm: routed.distanceKm,
		durationSeconds: routed.durationSeconds,
		edges,
	};
	const networkFit =
		ctx.anchors.networkFitMode === "bike-edges"
			? bikeNetworkFraction(edges)
			: ctx.anchors.networkFitMode === "anchored-vias"
				? anchoredViaFraction(plan)
				: undefined;
	const score = scoreCandidate(candidate, ctx.targetDistanceKm, ctx.surfacePreference, {
		networkFit,
		// A corridor route is never compact; staying corridor-shaped is
		// its equivalent virtue (same weight slot).
		...(ctx.end ? { corridorSanity: corridorSanity(routed.geometry, ctx.start, ctx.end, ctx.targetDistanceKm) } : {}),
	});
	return {
		...candidate,
		score,
		metersByBucket: surfaceMeters(edges),
		lowQuality: isLowQuality(score.overlap),
		shape: routed.shape,
	};
}

/**
 * Route, refine, trace, score and spur-repair one plan. Null when the engine
 * finds no usable path for it; port errors (a busy engine, an upstream
 * failure) propagate for the caller's tactic to decide.
 */
export async function candidateLifecycle(
	plan: CandidatePlan,
	port: RoutingPort,
	ctx: LifecycleContext,
): Promise<TracedCandidate | null> {
	const { start, targetDistanceKm, anchors } = ctx;
	let activePlan = plan;
	let routed = await routePlan(activePlan, port, ctx);
	if (!routed) return null;

	// One-shot radius refinement when the routed distance misses badly.
	// The refined ring is geometric again, so the anchors stage re-applies
	// (must-pass vias were extras on top of the geometric ring; rebuild
	// with the geometric count, then snap and re-inject).
	const geometricViaCount = plan.viaPoints.length - anchors.required.length;
	const refinedGeometric = ctx.refineDistance
		? refinePlanForDistance(start, activePlan, targetDistanceKm, routed.distanceKm, geometricViaCount)
		: null;
	const refined = refinedGeometric ? applyAnchors(refinedGeometric, anchors, start) : null;
	if (refined) {
		const rerouted = await routePlan(refined, port, ctx);
		if (rerouted && Math.abs(rerouted.distanceKm - targetDistanceKm) < Math.abs(routed.distanceKm - targetDistanceKm)) {
			routed = rerouted;
			activePlan = refined;
		}
	}

	// Spur repair: a via partway along a side road forces the loop to ride
	// in and back out (visible only after routing as a pinch around the
	// via). Move such vias to the pinch junction and route once more; the
	// loop then passes through naturally. Score decides which version wins.
	const repair = repairSpurVias(routed.geometry, activePlan.viaPoints, targetDistanceKm);
	let scored = await scoreRouted(activePlan, routed, port, ctx);
	// A must-pass via is the user's explicit choice; repair never moves it,
	// even when it pinches. Pool-snapped vias may move but lose their ref.
	const repairedVias = repair.viaPoints.map((point, i) =>
		activePlan.viaAnchors?.[i]?.required ? activePlan.viaPoints[i] : point,
	);
	const movedVia = (i: number) =>
		repairedVias[i][0] !== activePlan.viaPoints[i][0] || repairedVias[i][1] !== activePlan.viaPoints[i][1];
	if (repair.movedCount > 0 && repairedVias.some((_, i) => movedVia(i))) {
		const repairedPlan: CandidatePlan = {
			bearingDeg: activePlan.bearingDeg,
			viaPoints: repairedVias,
			viaAnchors: activePlan.viaAnchors?.map((anchor, i) => (movedVia(i) ? undefined : anchor)),
		};
		const rerouted = await routePlan(repairedPlan, port, ctx);
		if (rerouted) {
			const repairedScored = await scoreRouted(repairedPlan, rerouted, port, ctx);
			if (repairedScored.score.total > scored.score.total) scored = repairedScored;
		}
	}
	return scored;
}
