import type { Coordinate } from "../types";
import type { SnapEdge, SnapLocatePoint } from "./snap";
import type { CandidateEdge } from "./types";

// The routing port (ADR-0029): everything the generation pipeline asks of a
// routing engine. The API's RoutingEnginePort is the production Adapter, one
// per generation, bound to that generation's costing; it owns the engine
// protocol (location types, trace attributes) and its errors.

/** One routed leg as the engine returns it. */
export interface RouteLeg {
	/** Polyline6-encoded leg shape. */
	shape?: string;
	lengthKm: number;
	timeS: number;
}

export interface RoutingPort {
	/** Snap candidates for each point, in input order. */
	locate(points: SnapLocatePoint[]): Promise<({ edges: SnapEdge[] } | undefined)[]>;
	/**
	 * Route start → vias → end, with the vias passed `through` (no U-turn at
	 * them). Resolves null when the engine finds no path.
	 */
	route(start: Coordinate, vias: Coordinate[], end: Coordinate): Promise<RouteLeg[] | null>;
	/** The map-matched edges along a shape this engine produced. */
	traceEdges(shape: string): Promise<CandidateEdge[]>;
	/** Outer ring of the area reachable within `distanceKm` of road travel. */
	isochrone(center: Coordinate, distanceKm: number): Promise<Coordinate[]>;
}

/**
 * Thrown by a RoutingPort when the engine sheds load (at its concurrency cap)
 * instead of queueing. ROUTING_BUSY_POLICY decides per tactic whether that
 * fails the generation or only ends the tactic.
 */
export class RoutingBusy extends Error {
	constructor(message = "Routing is busy, try again shortly") {
		super(message);
		this.name = "RoutingBusy";
	}
}
