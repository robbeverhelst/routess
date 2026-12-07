import {
	type CandidateEdge,
	type Coordinate,
	decodePolyline6,
	type RouteLeg,
	RoutingBusy,
	type RoutingPort,
	type SnapLocatePoint,
	type ValhallaCostingRequest,
} from "@routess/core";

import {
	type LocatedPoint,
	RoutingEngine,
	RoutingNoPathError,
	RoutingShedError,
	type TracedEdge,
} from "../routing/routing-engine";

/** The engine shed the call: the pipeline's RoutingBusy, whose policy table decides. */
async function shedAsBusy<T>(call: Promise<T>): Promise<T> {
	try {
		return await call;
	} catch (err) {
		if (err instanceof RoutingShedError) throw new RoutingBusy(err.message);
		throw err;
	}
}

/**
 * The generation pipeline's RoutingPort over the RoutingEngine, bound to one
 * generation's costing. Owns the engine request shapes (via points typed
 * `through`, the walk-or-snap trace and its attribute list) and maps the
 * engine's errors: no path is a null route, a shed call is RoutingBusy.
 */
export class RoutingEnginePort implements RoutingPort {
	constructor(
		private readonly engine: RoutingEngine,
		private readonly costing: ValhallaCostingRequest,
	) {}

	locate(points: SnapLocatePoint[]): Promise<LocatedPoint[]> {
		return shedAsBusy(this.engine.locate(points, this.costing, "generation"));
	}

	isochrone(center: Coordinate, distanceKm: number): Promise<Coordinate[]> {
		return shedAsBusy(
			this.engine.isochrone({ lat: center[1], lon: center[0] }, this.costing, distanceKm, "generation"),
		);
	}

	route(start: Coordinate, vias: Coordinate[], end: Coordinate): Promise<RouteLeg[] | null> {
		return shedAsBusy(this.routeLegs(start, vias, end));
	}

	traceEdges(shape: string): Promise<CandidateEdge[]> {
		return shedAsBusy(this.traceCandidateEdges(shape));
	}

	private async routeLegs(start: Coordinate, vias: Coordinate[], end: Coordinate): Promise<RouteLeg[] | null> {
		try {
			const { legs } = await this.engine.route(
				[
					{ lat: start[1], lon: start[0], type: "break" },
					// `through` forbids U-turns at via points: the router must pass
					// through and keep going, which is what makes the loop a loop
					// (and keeps an a-to-b detour from collapsing back early).
					...vias.map(([lon, lat]) => ({ lat, lon, type: "through" as const })),
					{ lat: end[1], lon: end[0], type: "break" },
				],
				this.costing,
				"generation",
			);
			return legs;
		} catch (err) {
			if (err instanceof RoutingNoPathError) return null;
			throw err;
		}
	}

	private async traceCandidateEdges(shape: string): Promise<CandidateEdge[]> {
		// The shape comes verbatim from Valhalla's own route response, but
		// edge_walk still rejects it when costing nuances differ; walk_or_snap
		// tries the exact walk first and falls back to map matching.
		const trace = await this.engine.traceEdges(
			{
				shape: { polyline: shape },
				costing: this.costing,
				match: "walk-or-snap",
				attributes: ["wayId", "surface", "length", "headings", "shapeIndices", "bicycleNetwork", "roadClass"],
			},
			"generation",
		);

		// Edge midpoints (via the matched shape) feed surface-anchored planning.
		const matchedShape = typeof trace.shape === "string" ? decodePolyline6(trace.shape) : [];
		const midpointOf = (edge: TracedEdge): Coordinate | undefined => {
			const begin = edge.beginShapeIndex;
			const end = edge.endShapeIndex;
			if (typeof begin !== "number" || typeof end !== "number" || begin > end) return undefined;
			return matchedShape[Math.floor((begin + end) / 2)];
		};

		return trace.edges.map((edge) => ({
			wayId: edge.wayId,
			lengthKm: edge.lengthKm ?? 0,
			surface: edge.surface,
			beginHeadingDeg: edge.beginHeadingDeg,
			endHeadingDeg: edge.endHeadingDeg,
			midpoint: midpointOf(edge),
			onBikeNetwork: edge.onBikeNetwork === true,
			roadClass: edge.roadClass,
		}));
	}
}
