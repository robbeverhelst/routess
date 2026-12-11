import type { GenerationFailureCode } from "../generation/types";
import type { SurfaceBucket } from "../routing/types";

// One snapped via of a GenerationCandidate, in loop order. A via on a
// NodeNetwork Node carries its number in `ref`; an Anchor's via carries its
// display name.
export interface GenerationViaPointWire {
	lat: number;
	lon: number;
	ref?: string;
	name?: string;
}

// One GenerationCandidate as POST /api/v1/generation returns it (ADR 0029).
export interface GenerationCandidateWire {
	// Fan bearing that produced the candidate, in degrees.
	bearingDeg: number;
	// Snapped vias in loop order, excluding the start. Confirming the
	// candidate turns start + vias + start into the RouteDraft's Waypoints.
	viaPoints: GenerationViaPointWire[];
	// Polyline6-encoded RoutePath of the full loop.
	shape: string;
	distanceKm: number;
	durationSeconds: number;
	// Overlap, 0..100.
	overlapPct: number;
	// Weighted score, 0..1, higher is better.
	score: number;
	// Shown with a quality badge (elevated Overlap).
	lowQuality: boolean;
	// NetworkFit, 0..100; only when knooppunt mode found a Node pool (ADR 0037).
	networkFitPct?: number;
	// Meters per SurfaceBucket along the loop.
	surfaceMetersByBucket: Record<SurfaceBucket, number>;
}

export interface GenerationFailureWire {
	code: GenerationFailureCode;
	// Best Overlap among rejected candidates; explains all_candidates_low_quality.
	bestOverlapPct?: number;
}

export interface GenerateResponseWire {
	// Up to 3 diverse candidates, best score first; empty when generation failed.
	candidates: GenerationCandidateWire[];
	failure?: GenerationFailureWire;
}
