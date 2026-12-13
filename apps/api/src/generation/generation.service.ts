import { Injectable, Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
	type AnchorContext,
	anchorSnapRadiusKm,
	closestPointOnSegment,
	type Coordinate,
	destinationPoint,
	type GenerationAnchor,
	type GenerationFailureCode,
	type GenerationOutcome,
	haversineDistance,
	INACTIVE_ANCHORS,
	loopRadiusKm,
	MAX_REQUIRED_ANCHORS,
	RoutingBusy,
	runGeneration,
	singleDetourOffsetKm,
	type TracedCandidate,
	valhallaCostingFromPreferences,
} from "@routess/core";

import { RoutingEngine, RoutingShedError } from "../routing/routing-engine";
import { ROUTE_GENERATION_COMPLETED, type RouteGenerationCompletedEvent } from "../telemetry/domain-events";
import type { GenerateRequestDto, GenerateResponseDto, GenerationCandidateDto } from "./dto/generate.dto";
import { nodeKindForActivity, NodeNetworksService } from "./node-networks.service";
import { RoutingEnginePort } from "./routing-engine-port";

// The RouteGeneration Adapter (ADR-0029): fills the anchors stage (explicit
// anchors plus the NodeNetwork pool, ADR-0037), runs core's runGeneration over
// a RoutingEnginePort, emits ROUTE_GENERATION_COMPLETED and maps candidates
// to the response.

// Keep a single generation's fan from monopolising the shared 32-call
// concurrency cap (which sheds, not queues).
const MAX_PARALLEL_CANDIDATES = 4;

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
		const emit = (
			outcome: "succeeded" | "failed",
			valhallaCalls: number,
			extra: Partial<RouteGenerationCompletedEvent> = {},
		) => {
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

		const fail = (code: GenerationFailureCode, valhallaCalls: number, bestOverlapPct?: number): GenerateResponseDto => {
			emit("failed", valhallaCalls, { failureCode: code, bestOverlapPct });
			return {
				candidates: [],
				failure: { code, ...(bestOverlapPct !== undefined ? { bestOverlapPct } : {}) },
			};
		};

		const start: Coordinate = [request.start.lon, request.start.lat];
		const isAtoB = request.routeType === "a-to-b";
		const end: Coordinate | undefined = isAtoB && request.end ? [request.end.lon, request.end.lat] : undefined;
		if (isAtoB && (!end || haversineDistance(start, end) <= 0)) return fail("invalid_input", 0);

		let anchors: AnchorContext;
		try {
			anchors = await this.buildAnchorContext(request, start, end);
		} catch (err) {
			if (err instanceof GenerationFailure) return fail(err.failureCode, 0);
			throw err;
		}

		const costing = valhallaCostingFromPreferences(request.activity, request.preferences);
		let outcome: GenerationOutcome;
		try {
			outcome = await runGeneration(
				{
					start,
					end,
					targetDistanceKm: request.targetDistanceKm,
					heading: request.heading,
					surfacePreference: request.preferences.surfacePreference,
					excludeBearings: request.excludeBearings,
				},
				anchors,
				new RoutingEnginePort(this.engine, costing),
				{ concurrency: MAX_PARALLEL_CANDIDATES, warn: (message) => this.logger.warn(message) },
			);
		} catch (err) {
			// The engine shed calls where the policy says that fails the
			// generation: the caller gets the 503 (routing is busy), not a
			// failure code that blames the area.
			if (err instanceof RoutingBusy) throw new RoutingShedError();
			throw err;
		}

		if (outcome.failure) {
			return fail(outcome.failure.code, outcome.engineCalls, outcome.failure.bestOverlapPct);
		}
		const selected = outcome.candidates;
		emit("succeeded", outcome.engineCalls, {
			candidateCount: selected.length,
			bestOverlapPct: Math.round(selected[0].score.overlap * 100),
			usedIsochroneFallback: outcome.usedIsochroneFallback,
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

	private toDto(candidate: TracedCandidate): GenerationCandidateDto {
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
