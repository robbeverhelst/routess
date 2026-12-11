import type { SurfaceType } from "../routing/types";
import type { Coordinate } from "../types";
import { planAtoBCandidates } from "./corridor";
import { NODE_NETWORK_VIA_COUNT, planCandidateFan, planSurfaceWave, SURFACE_WAVE_TRIGGER_FIT } from "./fan";
import { isochroneContourKm, planIsochroneCandidates } from "./isochrone";
import {
	type AnchorContext,
	applyAnchors,
	candidateLifecycle,
	type LifecycleContext,
	type TracedCandidate,
} from "./lifecycle";
import { RoutingBusy, type RoutingPort } from "./port";
import { OVERLAP_WARN_LIMIT, selectDiverseCandidates } from "./selection";
import { bearingAlreadySeen, snapLocatePoints, snapPlans } from "./snap";
import { collectSurfaceAnchors, planSurfaceAnchoredCandidates } from "./surface-anchors";
import type { CandidatePlan, GenerationFailureCode, Heading } from "./types";

// The RouteGeneration pipeline (ADR-0029) from planned fan to selected
// GenerationCandidates: fan → isochrone fallback → surface wave → selection,
// driving a RoutingPort. The caller fills the anchors stage (ADR-0037) and
// owns telemetry and the response shape.

export type GenerationTactic = "fan" | "isochrone" | "surface-wave";

/**
 * What a busy engine (RoutingBusy) means in each tactic. `fail`: the
 * generation fails and the caller answers "routing is busy", not a failure
 * code that blames the area. `end-tactic`: the tactic stops and whatever the
 * earlier tactics produced still stands.
 *
 * Within a tactic, one busy candidate never sinks the batch: RoutingBusy
 * reaches this table only when a batch of plans routed nothing and at least
 * one of them was shed, or when the tactic's own locate or isochrone call was.
 * Other port errors: a candidate's error drops that candidate; the isochrone
 * fallback swallows them; the wave's bearing probe swallows a failed locate.
 */
export const ROUTING_BUSY_POLICY: Record<GenerationTactic, "fail" | "end-tactic"> = {
	fan: "fail",
	isochrone: "fail",
	"surface-wave": "end-tactic",
};

// Keep a single generation's fan from monopolising the engine's shared
// concurrency cap (which sheds, not queues).
export const DEFAULT_CANDIDATE_CONCURRENCY = 4;

// Surface-wave iteration: re-anchor on each new loop's fresh surface, stopping
// when a round adds little fit. Bounded so a generation can't fan out forever.
export const DEFAULT_MAX_WAVE_ROUNDS = 3;
const WAVE_IMPROVEMENT_EPSILON = 0.05;

// An anchored candidate steers through gravel by force, which risks spur-in-
// and-back excursions. Reject any the app would badge as low quality: a clean
// fan loop beats a gravelly one riddled with dead-ends. (= OVERLAP_WARN_LIMIT.)
const WAVE_MAX_OVERLAP = OVERLAP_WARN_LIMIT;

export interface GenerationInput {
	start: Coordinate;
	/** A-to-b destination; absent for loops. */
	end?: Coordinate;
	targetDistanceKm: number;
	heading: Heading;
	surfacePreference: SurfaceType;
	/** Bearings already shown to the user; regenerate excludes them. */
	excludeBearings?: number[];
}

export interface GenerationOptions {
	/** Candidates routed at once. I/O policy, so the caller decides. */
	concurrency?: number;
	maxWaveRounds?: number;
	/** Non-fatal problems (a failed candidate, a failed fallback). */
	warn?: (message: string) => void;
}

export interface GenerationOutcome {
	/** Selected and deduped, best first; empty when `failure` is set. */
	candidates: TracedCandidate[];
	failure: { code: GenerationFailureCode; bestOverlapPct?: number } | null;
	/** Calls made to the port (locate, route, trace, isochrone). */
	engineCalls: number;
	/** Tactics that ran, in order. */
	tactics: GenerationTactic[];
	/** The isochrone fallback produced the candidates the fan could not. */
	usedIsochroneFallback: boolean;
}

/** End a tactic on RoutingBusy when the table says so; anything else propagates. */
function endsTactic(tactic: GenerationTactic, err: unknown): boolean {
	return err instanceof RoutingBusy && ROUTING_BUSY_POLICY[tactic] === "end-tactic";
}

/** A port that counts every call made through it. */
function countingPort(port: RoutingPort): { port: RoutingPort; calls: () => number } {
	let calls = 0;
	const count = <T>(promise: Promise<T>): Promise<T> => {
		calls++;
		return promise;
	};
	return {
		calls: () => calls,
		port: {
			locate: (points) => count(port.locate(points)),
			route: (start, vias, end) => count(port.route(start, vias, end)),
			traceEdges: (shape) => count(port.traceEdges(shape)),
			isochrone: (center, distanceKm) => count(port.isochrone(center, distanceKm)),
		},
	};
}

/**
 * Run one RouteGeneration over the port. Resolves with candidates or a
 * structured failure; rejects with RoutingBusy when a `fail` tactic was shed,
 * and with any other port error the pipeline does not handle.
 */
export async function runGeneration(
	input: GenerationInput,
	anchors: AnchorContext,
	routingPort: RoutingPort,
	options: GenerationOptions = {},
): Promise<GenerationOutcome> {
	const { start, end, targetDistanceKm, surfacePreference, excludeBearings } = input;
	const concurrency = options.concurrency ?? DEFAULT_CANDIDATE_CONCURRENCY;
	const maxWaveRounds = options.maxWaveRounds ?? DEFAULT_MAX_WAVE_ROUNDS;
	const warn = options.warn ?? (() => {});
	const { port, calls } = countingPort(routingPort);
	const tactics: GenerationTactic[] = [];

	const outcome = (
		failure: GenerationOutcome["failure"],
		candidates: TracedCandidate[] = [],
		usedIsochroneFallback = false,
	): GenerationOutcome => ({ candidates, failure, engineCalls: calls(), tactics, usedIsochroneFallback });

	const lifecycle = (refineDistance: boolean, withEnd?: Coordinate): LifecycleContext => ({
		start,
		end: withEnd,
		targetDistanceKm,
		surfacePreference,
		anchors,
		refineDistance,
	});

	// Route a batch of plans, `concurrency` at a time. One failed candidate
	// never sinks the batch; a batch that routed nothing while the engine shed
	// calls rejects with RoutingBusy for the tactic's policy to decide.
	const routePlans = async (plans: CandidatePlan[], ctx: LifecycleContext): Promise<TracedCandidate[]> => {
		const results: TracedCandidate[] = [];
		const queue = [...plans];
		let shed: RoutingBusy | undefined;
		const worker = async () => {
			for (let plan = queue.shift(); plan; plan = queue.shift()) {
				try {
					const candidate = await candidateLifecycle(plan, port, ctx);
					if (candidate) results.push(candidate);
				} catch (err) {
					if (err instanceof RoutingBusy) shed = err;
					warn(`Candidate at bearing ${plan.bearingDeg} failed: ${(err as Error).message}`);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, plans.length) }, () => worker()));
		if (results.length === 0 && shed) throw shed;
		return results;
	};

	// One batched locate validates the start, the end and every via.
	const locateAndSnap = async (plans: CandidatePlan[], withEnd?: Coordinate) => {
		const located = await port.locate(snapLocatePoints(start, plans, surfacePreference, withEnd));
		return snapPlans(plans, located, { start, end: withEnd, targetDistanceKm, surfacePreference });
	};

	// The fan. Knooppunt mode rides on via density: a 5-via ring snapped onto
	// Nodes follows the network far better than the default 3 corners.
	const fanViaCount = anchors.networkFitMode ? NODE_NETWORK_VIA_COUNT : undefined;
	let plans = end
		? planAtoBCandidates(start, end, targetDistanceKm, excludeBearings)
		: planCandidateFan(start, input.heading, targetDistanceKm, excludeBearings, fanViaCount);
	if (plans.length === 0) return outcome({ code: "all_bearings_excluded" });
	plans = plans.map((plan) => applyAnchors(plan, anchors, start));

	tactics.push("fan");
	const snapped = await locateAndSnap(plans, end);
	if ("failure" in snapped) return outcome({ code: snapped.failure });
	const scored =
		snapped.plans.length > 0
			? // The corridor tactic places exact-budget detours; the loop fan's
				// ring-rescale refinement does not apply to it.
				await routePlans(snapped.plans, lifecycle(!end, end))
			: [];

	// Isochrone fallback (loops only): a fan that routes nothing usually means
	// hostile geometry (coast, canal belt), not an unroutable area; retry once
	// with vias on the reachability frontier.
	let usedIsochroneFallback = false;
	if (scored.length === 0 && !end) {
		tactics.push("isochrone");
		scored.push(...(await isochroneFallback()));
		usedIsochroneFallback = scored.length > 0;
	}
	if (scored.length === 0) return outcome({ code: "no_candidates_routable" });

	// The surface wave harvests loop anchors; the corridor tactic gets its
	// surface bias from the locate nudge alone.
	if (!end) scored.push(...(await surfaceWave(scored, plans)));

	const selected = selectDiverseCandidates(scored);
	if (selected.length === 0) {
		const bestOverlap = Math.min(...scored.map((c) => c.score.overlap));
		return outcome({ code: "all_candidates_low_quality", bestOverlapPct: Math.round(bestOverlap * 100) });
	}
	return outcome(null, selected, usedIsochroneFallback);

	/**
	 * Ask the engine which points are reachable at ~target/2.6 road distance
	 * and plan two-via loops along that frontier. Opportunistic: any failure
	 * but a busy engine just returns no candidates.
	 */
	async function isochroneFallback(): Promise<TracedCandidate[]> {
		try {
			const frontier = await port.isochrone(start, isochroneContourKm(targetDistanceKm));
			let frontierPlans = planIsochroneCandidates(start, frontier, input.heading, excludeBearings);
			if (frontierPlans.length === 0) return [];
			frontierPlans = frontierPlans.map((plan) => applyAnchors(plan, anchors, start));

			const snappedFrontier = await locateAndSnap(frontierPlans);
			if ("failure" in snappedFrontier) {
				warn(`Isochrone fallback failed: ${snappedFrontier.failure}`);
				return [];
			}
			if (snappedFrontier.plans.length === 0) return [];
			return await routePlans(snappedFrontier.plans, lifecycle(true));
		} catch (err) {
			if (err instanceof RoutingBusy && ROUTING_BUSY_POLICY.isochrone === "fail") throw err;
			warn(`Isochrone fallback failed: ${(err as Error).message}`);
			return [];
		}
	}

	// The surface wave (second-wave candidate tactic): when a strict surface
	// preference is still poorly met after the fan, exploit what the fan
	// learned. Harvest the matching surface runs from existing traces and route
	// a candidate anchored on them (the only lever that genuinely drags the
	// loop onto that network). Then iterate: each anchored loop crosses fresh
	// surface the fan never saw, so re-harvesting from it yields richer anchors
	// — a loop-until-no-improvement exploitation. If no anchors ever surface,
	// fall back to probing the bearings adjacent to the best-fitting candidate.
	async function surfaceWave(fanScored: TracedCandidate[], fanPlans: CandidatePlan[]): Promise<TracedCandidate[]> {
		const pref = surfacePreference;
		if (pref === "mixed" || fanScored.length === 0) return [];
		const best = fanScored.reduce((a, b) => (b.score.surfaceFit > a.score.surfaceFit ? b : a));
		if (best.score.surfaceFit >= SURFACE_WAVE_TRIGGER_FIT) return [];
		tactics.push("surface-wave");

		const produced: TracedCandidate[] = [];
		const pool = [...fanScored];
		let bestFit = best.score.surfaceFit;

		for (let round = 0; round < maxWaveRounds; round++) {
			const surfaceAnchors = collectSurfaceAnchors(pool, pref, start, targetDistanceKm);
			const anchoredPlans = planSurfaceAnchoredCandidates(start, surfaceAnchors, targetDistanceKm).filter(
				(plan) => !bearingAlreadySeen(plan.bearingDeg, excludeBearings),
			);
			// Anchor vias are midpoints of edges already traversed: on the network
			// by construction (no snap pass), and re-planning for distance would
			// rebuild the geometric ring (no refinement). Plans descend by via
			// count; take the first that routes, since many `through` points often
			// defeat the router.
			let routed: TracedCandidate | null = null;
			for (const plan of anchoredPlans) {
				// Wave plans stay a pure surface tactic (their vias are already on
				// the network); anchors are not re-applied, but NetworkFit is still
				// scored via the shared context so all candidates stay comparable.
				let candidate: TracedCandidate | undefined;
				try {
					[candidate] = await routePlans([plan], lifecycle(false));
				} catch (err) {
					if (endsTactic("surface-wave", err)) return produced;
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
		const usedBearings = [...fanPlans.map((p) => p.bearingDeg), ...(excludeBearings ?? [])];
		const wavePlans = planSurfaceWave(start, best.plan.bearingDeg, targetDistanceKm, usedBearings);
		if (wavePlans.length === 0) return [];

		let probe: Awaited<ReturnType<typeof locateAndSnap>>;
		try {
			probe = await locateAndSnap(wavePlans);
		} catch {
			// The wave is opportunistic; the fan's candidates stand on their own.
			return [];
		}
		if ("failure" in probe || probe.plans.length === 0) return [];
		try {
			return await routePlans(probe.plans, lifecycle(true));
		} catch (err) {
			if (endsTactic("surface-wave", err)) return [];
			throw err;
		}
	}
}
