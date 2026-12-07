import {
	type Coordinate,
	decodePolyline6,
	defaultPreferencesForActivity,
	type GenerationFailureCode,
	isDomainErrorPayload,
	type ProGateDetails,
	proGateOf,
	type RouteActivity,
	type RoutingPreferences,
	type Waypoint,
} from "@routess/core";

import { isFeatureLocked } from "@/features/billing/featureLocks";
import { useRoutingStore } from "@/features/routing/routingStore";
import { trackEvent } from "@/lib/analytics/track";
import { Logger } from "@/lib/logger";
import { getRuntimeConfig } from "@/lib/runtime-config";
import {
	type GenerationCandidateView,
	type GenerationRequestSnapshot,
	useGenerationStore,
} from "@/stores/generationStore";
import { useLoopPreferencesStore } from "@/stores/loopPreferencesStore";
import { useRedesignSettingsStore } from "@/stores/redesignSettingsStore";
import { useUiStore } from "@/stores/uiStore";

import { computeElevationForCandidate } from "./candidateElevation";

// Generation requests go through the API like routing does (ADR-0021 spirit,
// ADR-0029): the server runs the candidate fan next to Valhalla and returns
// scored candidates in one round trip.
const API_BASE_URL = getRuntimeConfig("VITE_API_URL") ?? "";
const GENERATION_URL = `${API_BASE_URL.replace(/\/+$/, "")}/api/v1/generation`;

interface ApiCandidate {
	bearingDeg: number;
	viaPoints: { lat: number; lon: number; ref?: string; name?: string }[];
	shape: string;
	distanceKm: number;
	durationSeconds: number;
	overlapPct: number;
	score: number;
	lowQuality: boolean;
	networkFitPct?: number;
	surfaceMetersByBucket: Record<"paved" | "compacted" | "unpaved" | "path", number>;
}

interface ApiGenerateResponse {
	candidates: ApiCandidate[];
	failure?: { code: GenerationFailureCode; bestOverlapPct?: number };
}

function resolvePreferences(activity: RouteActivity): RoutingPreferences {
	const draftPrefs = useRoutingStore.getState().routingPreferences;
	if (draftPrefs) return draftPrefs;
	const userDefaults = useRedesignSettingsStore.getState().routingDefaults;
	return userDefaults?.[activity] ?? defaultPreferencesForActivity(activity);
}

function distanceBucket(targetKm: number): string {
	if (targetKm < 5) return "<5km";
	if (targetKm < 15) return "5-15km";
	if (targetKm < 30) return "15-30km";
	if (targetKm < 60) return "30-60km";
	return "60km+";
}

function durationBucket(ms: number): string {
	if (ms < 1000) return "<1s";
	if (ms < 3000) return "1-3s";
	if (ms < 8000) return "3-8s";
	return "8s+";
}

function deltaBucket(actualKm: number, targetKm: number): string {
	const pct = Math.abs(actualKm - targetKm) / targetKm;
	if (pct <= 0.05) return "<5%";
	if (pct <= 0.1) return "5-10%";
	if (pct <= 0.2) return "10-20%";
	return "20%+";
}

const FAILURE_TO_EVENT_REASON: Record<GenerationFailureCode, "no_route_found" | "provider_error" | "invalid_input"> = {
	invalid_input: "invalid_input",
	start_not_routable: "no_route_found",
	end_not_routable: "no_route_found",
	no_candidates_routable: "no_route_found",
	all_candidates_low_quality: "no_route_found",
	all_bearings_excluded: "no_route_found",
	provider_unavailable: "provider_error",
};

export async function startGeneration(
	start: Coordinate,
	options?: { regenerate?: boolean; end?: Coordinate },
): Promise<void> {
	const store = useGenerationStore.getState();
	const loopPrefs = useLoopPreferencesStore.getState();
	const activity = useUiStore.getState().activityType;
	const preferences = resolvePreferences(activity);

	// Generation biases costing toward the loop form's surface choice, not the
	// draft's previous surface preference.
	const requestPreferences: RoutingPreferences = { ...preferences, surfacePreference: loopPrefs.surface };

	// On regenerate the snapshot's end wins: the store's `end` may say
	// "map center", which has moved since the original request.
	const end = options?.regenerate ? store.request?.end : options?.end;
	const routeType = end ? ("a-to-b" as const) : ("loop" as const);

	// Knooppunt routes are Pro (ADR 0039): a preference kept from before the
	// gate is not sent while the account is off Pro.
	const preferNodeNetworks = loopPrefs.preferNodeNetworks && !isFeatureLocked("node_network_generation");

	const request: GenerationRequestSnapshot = {
		routeType,
		start,
		...(end ? { end } : {}),
		activity,
		targetDistanceKm: loopPrefs.distanceKm,
		heading: loopPrefs.heading,
		surface: loopPrefs.surface,
		preferNodeNetworks,
		landmarks: loopPrefs.landmarks.map((l) => ({ coord: l.coord, name: l.name })),
		preferences: requestPreferences,
	};

	const excludeBearings = options?.regenerate ? store.shownBearings : [];
	useGenerationStore.getState().startLoading(request);

	trackEvent({
		name: "route_generation_started",
		properties: {
			activity,
			route_type: routeType,
			target_distance_m_bucket: distanceBucket(loopPrefs.distanceKm),
			surface_type: loopPrefs.surface,
			heading: loopPrefs.heading,
		},
	});

	const startedAt = performance.now();
	let response: Response;
	try {
		response = await fetch(GENERATION_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				start: { lat: start[1], lon: start[0] },
				...(end ? { routeType: "a-to-b", end: { lat: end[1], lon: end[0] } } : {}),
				activity,
				targetDistanceKm: loopPrefs.distanceKm,
				heading: loopPrefs.heading,
				preferences: requestPreferences,
				...(preferNodeNetworks ? { preferNodeNetworks: true } : {}),
				...(request.landmarks.length > 0
					? {
							anchors: request.landmarks.map((l) => ({
								lat: l.coord[1],
								lon: l.coord[0],
								name: l.name,
								required: true,
							})),
						}
					: {}),
				...(excludeBearings.length > 0 ? { excludeBearings } : {}),
			}),
		});
	} catch (err) {
		Logger.warn("[Generation] transport failure:", err);
		failWith("provider_unavailable", activity, routeType);
		return;
	}

	if (response.status === 429) {
		const quota = await readQuotaDetails(response);
		if (quota) {
			useGenerationStore.getState().setFailure({ code: "quota_exceeded", ...quota });
			trackEvent({
				name: "route_generation_failed",
				properties: { activity, route_type: routeType, failure_reason: "quota_exceeded" },
			});
			// A signed-in free User (anonymous callers are offered sign-in instead).
			if (quota.upgrade === "pro") trackEvent({ name: "generation_quota_hit", properties: { limit: quota.limit } });
			return;
		}
	}

	if (response.status === 403) {
		const gate = await readProGate(response);
		if (gate) {
			useGenerationStore.getState().setFailure({ code: "pro_required", feature: gate.feature });
			return;
		}
	}

	if (!response.ok) {
		Logger.warn(`[Generation] API returned ${response.status}`);
		failWith(response.status === 400 ? "invalid_input" : "provider_unavailable", activity, routeType);
		return;
	}

	const data = (await response.json()) as ApiGenerateResponse;
	if (data.failure || data.candidates.length === 0) {
		const code = data.failure?.code ?? "no_candidates_routable";
		useGenerationStore.getState().setFailure({
			code,
			...(data.failure?.bestOverlapPct !== undefined ? { bestOverlapPct: data.failure.bestOverlapPct } : {}),
		});
		trackEvent({
			name: "route_generation_failed",
			properties: { activity, route_type: routeType, failure_reason: FAILURE_TO_EVENT_REASON[code] },
		});
		return;
	}

	const candidates: GenerationCandidateView[] = data.candidates.map((c) => ({
		bearingDeg: c.bearingDeg,
		viaPoints: c.viaPoints.map((p) => [p.lon, p.lat] as Coordinate),
		viaMeta: c.viaPoints.map((p) =>
			p.ref !== undefined || p.name !== undefined ? { ref: p.ref, name: p.name } : undefined,
		),
		geometry: decodePolyline6(c.shape),
		distanceKm: c.distanceKm,
		durationSeconds: c.durationSeconds,
		overlapPct: c.overlapPct,
		score: c.score,
		lowQuality: c.lowQuality,
		...(c.networkFitPct !== undefined ? { networkFitPct: c.networkFitPct } : {}),
		surfaceMetersByBucket: c.surfaceMetersByBucket,
		elevationGainM: null,
	}));

	useGenerationStore.getState().setCandidates(candidates);

	trackEvent({
		name: "route_generation_succeeded",
		properties: {
			activity,
			route_type: routeType,
			candidate_count: candidates.length,
			duration_ms_bucket: durationBucket(performance.now() - startedAt),
			delta_from_target_pct_bucket: deltaBucket(candidates[0].distanceKm, loopPrefs.distanceKm),
		},
	});

	// Elevation per candidate samples in the background; the cards fill in.
	candidates.forEach((candidate, index) => {
		void computeElevationForCandidate(candidate.geometry).then((gain) => {
			if (gain !== null) useGenerationStore.getState().setCandidateElevation(index, gain);
		});
	});
}

// The daily generation quota answers 429 with details naming the cap and what
// lifts it (sign in, or Pro); a per-minute throttle 429 has no such details.
async function readQuotaDetails(
	response: Response,
): Promise<{ limit: number; upgrade: "sign_in" | "pro" | null } | null> {
	try {
		const body = (await response.json()) as {
			details?: { reason?: string; limit?: number; upgrade?: "sign_in" | "pro" | null };
		};
		if (body.details?.reason !== "generation_quota" || typeof body.details.limit !== "number") return null;
		return { limit: body.details.limit, upgrade: body.details.upgrade ?? null };
	} catch {
		return null;
	}
}

// A Pro gate (ADR 0039) answers 403 with details naming the Feature.
async function readProGate(response: Response): Promise<ProGateDetails | null> {
	try {
		const body: unknown = await response.json();
		return isDomainErrorPayload(body) ? proGateOf(body) : null;
	} catch {
		return null;
	}
}

function failWith(code: GenerationFailureCode, activity: RouteActivity, routeType: "loop" | "a-to-b"): void {
	useGenerationStore.getState().setFailure({ code });
	trackEvent({
		name: "route_generation_failed",
		properties: { activity, route_type: routeType, failure_reason: FAILURE_TO_EVENT_REASON[code] },
	});
}

/** Display name for a via: landmark name, or the knooppunt the via sits on. */
function viaName(meta: { ref?: string; name?: string } | undefined): string | undefined {
	if (!meta) return undefined;
	if (meta.name) return meta.name;
	return meta.ref !== undefined ? `Knooppunt ${meta.ref}` : undefined;
}

/**
 * The Waypoints a confirmed candidate carries into the RouteDraft. Vias on a
 * Node or landmark keep its name (it travels into GPX export). Loops close
 * back on the start; a-to-b ends at the routed geometry's last point.
 */
export function candidateWaypoints(candidate: GenerationCandidateView, routeType: "loop" | "a-to-b"): Waypoint[] {
	const start = candidate.geometry[0];
	const end = routeType === "a-to-b" ? candidate.geometry[candidate.geometry.length - 1] : start;
	return [
		{ coord: start, type: "routed" },
		...candidate.viaPoints.map((coord, i): Waypoint => {
			const name = viaName(candidate.viaMeta[i]);
			return { coord, type: "routed", ...(name ? { name } : {}) };
		}),
		{ coord: end, type: "routed" },
	];
}
