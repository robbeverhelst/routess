import { Injectable, Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
	type AnchorContext,
	anchorSnapRadiusKm,
	applyAnchors,
	bearingAlreadySeen,
	candidateLifecycle,
	type CandidatePlan,
	closestPointOnSegment,
	collectSurfaceAnchors,
	type Coordinate,
	destinationPoint,
	type GenerationAnchor,
	type GenerationFailureCode,
	haversineDistance,
	INACTIVE_ANCHORS,
	isochroneContourKm,
	type LifecycleContext,
	loopRadiusKm,
	MAX_REQUIRED_ANCHORS,
	NODE_NETWORK_VIA_COUNT,
	OVERLAP_WARN_LIMIT,
	planAtoBCandidates,
	planCandidateFan,
	planIsochroneCandidates,
	planSurfaceAnchoredCandidates,
	planSurfaceWave,
	type RoutingPort,
	type ScoredCandidate,
	selectDiverseCandidates,
	singleDetourOffsetKm,
	snapLocatePoints,
	snapPlans,
	SURFACE_WAVE_TRIGGER_FIT,
	type SurfaceType,
	valhallaCostingFromPreferences,
	type ValhallaCostingRequest,
} from "@routess/core";

import { RoutingEngine, RoutingShedError } from "../routing/routing-engine";
import { ROUTE_GENERATION_COMPLETED, type RouteGenerationCompletedEvent } from "../telemetry/domain-events";
import type { GenerateRequestDto, GenerateResponseDto, GenerationCandidateDto } from "./dto/generate.dto";
import { nodeKindForActivity, NodeNetworksService } from "./node-networks.service";
import { RoutingEnginePort } from "./routing-engine-port";

// Orchestrates the RouteGeneration pipeline (ADR-0029): the pure stages and
// the per-candidate lifecycle live in @routess/core; this service runs the
// tactics (fan, isochrone fallback, surface wave) over one batched locate for
// snap validation and a RoutingEnginePort that routes and traces candidates.

// Keep a single generation's fan from monopolising the shared 32-call
// concurrency cap (which sheds, not queues).
const MAX_PARALLEL_CANDIDATES = 4;

// Surface-wave iteration: re-anchor on each new loop's fresh surface, stopping
// when a round adds little fit. Bounded so a generation can't fan out forever.
const MAX_WAVE_ROUNDS = 3;
const WAVE_IMPROVEMENT_EPSILON = 0.05;

// An anchored candidate steers through gravel by force, which risks spur-in-
// and-back excursions. Reject any the app would badge as low quality: a clean
// fan loop beats a gravelly one riddled with dead-ends. (= OVERLAP_WARN_LIMIT.)
const WAVE_MAX_OVERLAP = OVERLAP_WARN_LIMIT;

class GenerationFailure extends Error {
	constructor(readonly failureCode: GenerationFailureCode) {
		super(failureCode);
	}
}

/** Nearest point on the loop geometry, refined onto the adjacent segments. */
function projectOntoGeometry(point: Coordinate, geometry: Coordinate[]): Coordinate {
	if (geometry.length === 0) return point;
	let nearestIndex = 0;
	let nearestKm = Infinity;
	for (let i = 0; i < geometry.length; i++) {
		const km = haversineDistance(point, geometry[i]);
		if (km < nearestKm) {
			nearestKm = km;
			nearestIndex = i;
		}
	}
	let best = geometry[nearestIndex];
	let bestKm = nearestKm;
	for (const j of [nearestIndex - 1, nearestIndex]) {
		if (j < 0 || j + 1 >= geometry.length) continue;
		const projected = closestPointOnSegment(point, geometry[j], geometry[j + 1]);
		const km = haversineDistance(point, projected);
		if (km < bestKm) {
			bestKm = km;
			best = projected;
		}
	}
	return best;
}

@Injectable()
export class GenerationService {
	private readonly logger = new Logger(GenerationService.name);

	constructor(
		private readonly engine: RoutingEngine,
		private readonly nodeNetworks: NodeNetworksService,
		private readonly eventEmitter: EventEmitter2,
	) {}

	async generate(request: GenerateRequestDto): Promise<GenerateResponseDto> {
		const startedAt = performance.now();
		let valhallaCalls = 0;
		const countCall = <T>(promise: Promise<T>): Promise<T> => {
			valhallaCalls++;
			return promise;
		};

		const emit = (outcome: "succeeded" | "failed", extra: Partial<RouteGenerationCompletedEvent> = {}) => {
			const event: RouteGenerationCompletedEvent = {
				outcome,
				activity: request.activity,
				durationMs: Math.round(performance.now() - startedAt),
				valhallaCalls,
				candidateCount: 0,
				...extra,
			};
			this.eventEmitter.emit(ROUTE_GENERATION_COMPLETED, event);
		};

		const fail = (code: GenerationFailureCode, bestOverlapPct?: number): GenerateResponseDto => {
			emit("failed", { failureCode: code, bestOverlapPct });
			return {
				candidates: [],
				failure: { code, ...(bestOverlapPct !== undefined ? { bestOverlapPct } : {}) },
			};
		};

		const start: Coordinate = [request.start.lon, request.start.lat];
		const costing = valhallaCostingFromPreferences(request.activity, request.preferences);
		const port = new RoutingEnginePort(this.engine, costing, () => {
			valhallaCalls++;
		});

		const isAtoB = request.routeType === "a-to-b";
		const end: Coordinate | undefined = isAtoB && request.end ? [request.end.lon, request.end.lat] : undefined;
		if (isAtoB && (!end || haversineDistance(start, end) <= 0)) return fail("invalid_input");

		let anchors: AnchorContext;
		try {
			anchors = await this.buildAnchorContext(request, start, end);
		} catch (err) {
			if (err instanceof GenerationFailure) return fail(err.failureCode);
			throw err;
		}

		// Knooppunt mode rides on via density: a 5-via ring snapped onto Nodes
		// follows the network far better than the default 3 corners.
		const fanViaCount = anchors.networkFitMode ? NODE_NETWORK_VIA_COUNT : undefined;
		let plans = end
			? planAtoBCandidates(start, end, request.targetDistanceKm, request.excludeBearings)
			: planCandidateFan(start, request.heading, request.targetDistanceKm, request.excludeBearings, fanViaCount);
		if (plans.length === 0) return fail("all_bearings_excluded");
		plans = plans.map((plan) => applyAnchors(plan, anchors, start));

		// One batched /locate validates the start, end, and every via point:
		// vias in fields, water, or off-network get their candidate dropped or
		// snapped to the correlated road position (the dead-end-spur fix).
		let snappedPlans: CandidatePlan[];
		try {
			snappedPlans = await countCall(
				this.locateAndSnap(start, plans, request.targetDistanceKm, costing, request.preferences.surfacePreference, end),
			);
		} catch (err) {
			if (err instanceof GenerationFailure) return fail(err.failureCode);
			throw err;
		}
		const scored =
			snappedPlans.length > 0
				? await this.routeAndScore(snappedPlans, start, request, anchors, port, {
						// The corridor tactic places exact-budget detours; the loop
						// fan's ring-rescale refinement does not apply to it.
						refineDistance: !end,
						end,
					})
				: [];

		// Isochrone fallback (generation v2, loops only): a fan that routes
		// nothing usually means hostile geometry (coast, canal belt), not an
		// unroutable area — retry once with vias on the reachability frontier.
		let usedIsochroneFallback = false;
		if (scored.length === 0 && !end) {
			scored.push(...(await this.isochroneFallback(start, request, costing, anchors, port, countCall)));
			usedIsochroneFallback = scored.length > 0;
		}
		if (scored.length === 0) return fail("no_candidates_routable");

		// The surface wave harvests loop anchors; the corridor tactic gets its
		// surface bias from the locate nudge alone.
		if (!end) {
			scored.push(...(await this.surfaceWave(scored, plans, start, request, costing, anchors, port, countCall)));
		}

		const selected = selectDiverseCandidates(scored);
		if (selected.length === 0) {
			const bestOverlap = Math.min(...scored.map((c) => c.score.overlap));
			return fail("all_candidates_low_quality", Math.round(bestOverlap * 100));
		}

		emit("succeeded", {
			candidateCount: selected.length,
			bestOverlapPct: Math.round(selected[0].score.overlap * 100),
			usedIsochroneFallback,
			...(selected[0].score.networkFit !== undefined
				? { bestNetworkFitPct: Math.round(selected[0].score.networkFit * 100) }
				: {}),
		});

		return { candidates: selected.map((candidate) => this.toDto(candidate)) };
	}

	/**
	 * The anchors stage input for one generation (ADR-0037): explicit client
	 * anchors split into pool and must-pass, plus the server-derived Node pool
	 * when knooppunt mode is on. Fail-open on the Node side; fail-honest
	 * (invalid_input) on contract violations in explicit anchors.
	 */
	private async buildAnchorContext(
		request: GenerateRequestDto,
		start: Coordinate,
		end?: Coordinate,
	): Promise<AnchorContext> {
		const explicit: GenerationAnchor[] = (request.anchors ?? []).map((anchor) => ({
			coordinate: [anchor.lon, anchor.lat] as Coordinate,
			ref: anchor.ref,
			name: anchor.name,
			required: anchor.required === true,
		}));

		const required = explicit.filter((anchor) => anchor.required);
		// A must-pass anchor the route cannot plausibly reach is a contract
		// error, not a hint to stretch the route across the map.
		const maxReachKm = request.targetDistanceKm / 2;
		const reachable = (anchor: GenerationAnchor) =>
			haversineDistance(start, anchor.coordinate) <= maxReachKm ||
			(end !== undefined && haversineDistance(end, anchor.coordinate) <= maxReachKm);
		if (required.length > MAX_REQUIRED_ANCHORS || !required.every(reachable)) {
			throw new GenerationFailure("invalid_input");
		}

		const pool = explicit.filter((anchor) => !anchor.required);
		let networkFitMode: AnchorContext["networkFitMode"] = null;
		if (request.preferNodeNetworks) {
			// Loops: vias reach up to 2× the loop radius from the start.
			// A-to-b: vias sit within the single-detour offset of the corridor.
			// Pad by the snap radius so edge-of-reach vias still find a Node.
			const padKm =
				(end
					? singleDetourOffsetKm(haversineDistance(start, end), request.targetDistanceKm)
					: 2 * loopRadiusKm(request.targetDistanceKm)) + anchorSnapRadiusKm(request.targetDistanceKm);
			const corners = [start, ...(end ? [end] : [])];
			const lons = corners.map((c) => c[0]);
			const lats = corners.map((c) => c[1]);
			const north = destinationPoint([lons[0], Math.max(...lats)], 0, padKm);
			const south = destinationPoint([lons[0], Math.min(...lats)], 180, padKm);
			const east = destinationPoint([Math.max(...lons), lats[0]], 90, padKm);
			const west = destinationPoint([Math.min(...lons), lats[0]], 270, padKm);
			const nodes = await this.nodeNetworks.anchorsForBbox(
				{ minLon: west[0], minLat: south[1], maxLon: east[0], maxLat: north[1] },
				nodeKindForActivity(request.activity),
			);
			if (nodes.length > 0) {
				pool.push(...nodes);
				networkFitMode = request.activity === "cycle" ? "bike-edges" : "anchored-vias";
			}
		}

		if (pool.length === 0 && required.length === 0) return INACTIVE_ANCHORS;
		return { pool, required, snapRadiusKm: anchorSnapRadiusKm(request.targetDistanceKm), networkFitMode };
	}

	private async locateAndSnap(
		start: Coordinate,
		plans: CandidatePlan[],
		targetDistanceKm: number,
		costing: ValhallaCostingRequest,
		surfacePreference: SurfaceType,
		end?: Coordinate,
	): Promise<CandidatePlan[]> {
		const located = await this.engine.locate(
			snapLocatePoints(start, plans, surfacePreference, end),
			costing,
			"generation",
		);
		const result = snapPlans(plans, located, { start, end, targetDistanceKm, surfacePreference });
		if ("failure" in result) throw new GenerationFailure(result.failure);
		return result.plans;
	}

	private async routeAndScore(
		plans: CandidatePlan[],
		start: Coordinate,
		request: GenerateRequestDto,
		anchors: AnchorContext,
		port: RoutingPort,
		options: { refineDistance: boolean; end?: Coordinate } = { refineDistance: true },
	): Promise<(ScoredCandidate & { shape: string })[]> {
		const ctx: LifecycleContext = {
			start,
			end: options.end,
			targetDistanceKm: request.targetDistanceKm,
			surfacePreference: request.preferences.surfacePreference,
			anchors,
			refineDistance: options.refineDistance,
		};
		const results: (ScoredCandidate & { shape: string })[] = [];
		const queue = [...plans];
		let shed: RoutingShedError | undefined;

		const worker = async () => {
			for (let plan = queue.shift(); plan; plan = queue.shift()) {
				try {
					const candidate = await candidateLifecycle(plan, port, ctx);
					if (candidate) results.push(candidate);
				} catch (err) {
					if (err instanceof RoutingShedError) shed = err;
					// One failed candidate never sinks the generation; the fan has more.
					this.logger.warn(`Candidate at bearing ${plan.bearingDeg} failed: ${(err as Error).message}`);
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_CANDIDATES, plans.length) }, () => worker()));
		// Nothing routed and the engine shed calls: the caller gets the 503
		// (routing is busy), not a no_candidates_routable that blames the area.
		if (results.length === 0 && shed) throw shed;
		return results;
	}

	// The surface wave (second-wave candidate tactic): when a strict surface
	// preference is still poorly met after the fan, exploit what the fan
	// learned. Harvest the matching surface runs from existing traces and route
	// a candidate anchored on them (the only lever that genuinely drags the
	// loop onto that network). Then iterate: each anchored loop crosses fresh
	// surface the fan never saw, so re-harvesting from it yields richer anchors
	// — a loop-until-no-improvement exploitation. If no anchors ever surface,
	// fall back to probing the bearings adjacent to the best-fitting candidate.
	private async surfaceWave(
		scored: (ScoredCandidate & { shape: string })[],
		fanPlans: CandidatePlan[],
		start: Coordinate,
		request: GenerateRequestDto,
		costing: ValhallaCostingRequest,
		anchors: AnchorContext,
		port: RoutingPort,
		countCall: <T>(promise: Promise<T>) => Promise<T>,
	): Promise<(ScoredCandidate & { shape: string })[]> {
		const pref = request.preferences.surfacePreference;
		if (pref === "mixed" || scored.length === 0) return [];
		const best = scored.reduce((a, b) => (b.score.surfaceFit > a.score.surfaceFit ? b : a));
		if (best.score.surfaceFit >= SURFACE_WAVE_TRIGGER_FIT) return [];

		const produced: (ScoredCandidate & { shape: string })[] = [];
		const pool = [...scored];
		let bestFit = best.score.surfaceFit;

		for (let round = 0; round < MAX_WAVE_ROUNDS; round++) {
			const surfaceAnchors = collectSurfaceAnchors(pool, pref, start, request.targetDistanceKm);
			const plans = planSurfaceAnchoredCandidates(start, surfaceAnchors, request.targetDistanceKm).filter(
				(plan) => !bearingAlreadySeen(plan.bearingDeg, request.excludeBearings),
			);
			// Anchor vias are midpoints of edges already traversed: on the network
			// by construction (no snap pass), and re-planning for distance would
			// rebuild the geometric ring (no refinement). Plans descend by via
			// count; take the first that routes, since many `through` points often
			// defeat the router.
			let routed: (ScoredCandidate & { shape: string }) | null = null;
			for (const plan of plans) {
				// Wave plans stay a pure surface tactic (their vias are already on
				// the network); anchors are not re-applied, but NetworkFit is still
				// scored via the shared context so all candidates stay comparable.
				let candidate: (ScoredCandidate & { shape: string }) | undefined;
				try {
					[candidate] = await this.routeAndScore([plan], start, request, anchors, port, {
						refineDistance: false,
					});
				} catch (err) {
					// A shed wave still leaves the fan's candidates to return.
					if (err instanceof RoutingShedError) return produced;
					throw err;
				}
				// Forcing the loop through gravel can spur in and back out; a
				// candidate with too much overlap reads as dead-ends, so skip it
				// and let the cascade's fewer-via plans try a cleaner shape.
				if (candidate && candidate.score.overlap <= WAVE_MAX_OVERLAP) {
					routed = candidate;
					break;
				}
			}
			if (!routed) break;

			produced.push(routed);
			pool.push(routed);
			// Stop once a round stops meaningfully improving surface fit.
			if (routed.score.surfaceFit <= bestFit + WAVE_IMPROVEMENT_EPSILON) break;
			bestFit = routed.score.surfaceFit;
		}
		if (produced.length > 0) return produced;

		// No anchors ever surfaced: probe bearings adjacent to the best fit.
		const usedBearings = [...fanPlans.map((p) => p.bearingDeg), ...(request.excludeBearings ?? [])];
		const wavePlans = planSurfaceWave(start, best.plan.bearingDeg, request.targetDistanceKm, usedBearings);
		if (wavePlans.length === 0) return [];

		let snapped: CandidatePlan[];
		try {
			snapped = await countCall(this.locateAndSnap(start, wavePlans, request.targetDistanceKm, costing, pref));
		} catch {
			// The wave is opportunistic; the fan's candidates stand on their own.
			return [];
		}
		if (snapped.length === 0) return [];
		try {
			return await this.routeAndScore(snapped, start, request, anchors, port);
		} catch (err) {
			// A shed wave still leaves the fan's candidates to return.
			if (err instanceof RoutingShedError) return [];
			throw err;
		}
	}

	/**
	 * The isochrone fallback tactic: ask Valhalla which points are reachable
	 * at ~target/2.6 road distance and plan two-via loops along that frontier.
	 * Opportunistic like the wave — any failure just returns no candidates.
	 */
	private async isochroneFallback(
		start: Coordinate,
		request: GenerateRequestDto,
		costing: ValhallaCostingRequest,
		anchors: AnchorContext,
		port: RoutingPort,
		countCall: <T>(promise: Promise<T>) => Promise<T>,
	): Promise<(ScoredCandidate & { shape: string })[]> {
		try {
			const frontier = await countCall(
				this.engine.isochrone(
					{ lat: start[1], lon: start[0] },
					costing,
					isochroneContourKm(request.targetDistanceKm),
					"generation",
				),
			);

			let plans = planIsochroneCandidates(start, frontier, request.heading, request.excludeBearings);
			if (plans.length === 0) return [];
			plans = plans.map((plan) => applyAnchors(plan, anchors, start));

			const snapped = await countCall(
				this.locateAndSnap(start, plans, request.targetDistanceKm, costing, request.preferences.surfacePreference),
			);
			if (snapped.length === 0) return [];
			return await this.routeAndScore(snapped, start, request, anchors, port);
		} catch (err) {
			if (err instanceof RoutingShedError) throw err;
			this.logger.warn(`Isochrone fallback failed: ${(err as Error).message}`);
			return [];
		}
	}

	private toDto(candidate: ScoredCandidate & { shape: string }): GenerationCandidateDto {
		return {
			bearingDeg: candidate.plan.bearingDeg,
			// Vias project onto the routed loop so waypoint markers sit exactly
			// on the road the loop uses (the locate snap can sit on a parallel
			// edge the router didn't pick).
			viaPoints: candidate.plan.viaPoints
				.map((via) => projectOntoGeometry(via, candidate.geometry))
				.map(([lon, lat], i) => {
					const anchor = candidate.plan.viaAnchors?.[i];
					return {
						lat,
						lon,
						...(anchor?.ref !== undefined ? { ref: anchor.ref } : {}),
						...(anchor?.name !== undefined ? { name: anchor.name } : {}),
					};
				}),
			shape: candidate.shape,
			distanceKm: candidate.distanceKm,
			durationSeconds: candidate.durationSeconds,
			overlapPct: Math.round(candidate.score.overlap * 100),
			score: Number(candidate.score.total.toFixed(3)),
			lowQuality: candidate.lowQuality,
			...(candidate.score.networkFit !== undefined
				? { networkFitPct: Math.round(candidate.score.networkFit * 100) }
				: {}),
			surfaceMetersByBucket: {
				paved: Math.round(candidate.metersByBucket.paved),
				compacted: Math.round(candidate.metersByBucket.compacted),
				unpaved: Math.round(candidate.metersByBucket.unpaved),
				path: Math.round(candidate.metersByBucket.path),
			},
		};
	}
}
