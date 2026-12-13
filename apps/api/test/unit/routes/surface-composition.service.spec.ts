import { describe, expect, it } from "bun:test";

import type { EntityManager } from "@mikro-orm/core";
import type { Coordinate } from "@routess/core";
import { Route } from "src/entities/route.entity";
import { SurfaceCompositionService } from "src/routes/surface-composition.service";
import type { EdgeTraceRequest } from "src/routing/routing-engine";

import { FakeRoutingEngine } from "../../fixtures/mocks/fake-routing-engine";

// SurfaceCompositionService on a forked in-memory EntityManager and the fake
// RoutingEngine. Derivation is fail-open: every failure leaves the column
// alone and resolves.

// The engine classifies each edge into a SurfaceBucket (#539); the provider
// label rides along as osmSurface.
const EDGES = [
	{ surface: "paved" as const, osmSurface: "paved_smooth", lengthKm: 1, beginShapeIndex: 0, endShapeIndex: 1 },
	{ surface: "unpaved" as const, osmSurface: "gravel", lengthKm: 0.5, beginShapeIndex: 1, endShapeIndex: 2 },
];

function line(points: number): Coordinate[] {
	return Array.from({ length: points }, (_, i) => [3.7 + i * 0.0001, 51 + i * 0.00005] as Coordinate);
}

function makeService(options: { route?: Partial<Route> | null; findFails?: boolean; flushFails?: boolean } = {}) {
	const route =
		options.route === null ? null : Object.assign(new Route(), { id: 5, geometry: line(3), ...options.route });
	const forks: number[] = [];
	const flushed: Route[] = [];
	const em = {
		fork: () => {
			forks.push(1);
			return {
				findOne: async (entity: unknown, where: unknown) => {
					if (options.findFails) throw new Error("db down");
					expect(entity).toBe(Route);
					expect(where).toEqual({ id: 5 });
					return route;
				},
				persist: (r: Route) => ({
					flush: async () => {
						if (options.flushFails) throw new Error("flush failed");
						flushed.push(r);
					},
				}),
			};
		},
	} as unknown as EntityManager;
	const engine = new FakeRoutingEngine();
	const requests: EdgeTraceRequest[] = [];
	engine.traceEdgesHandler = (request) => {
		requests.push(request);
		return { edges: EDGES, shape: "matched-shape" };
	};
	return { service: new SurfaceCompositionService(em, engine), route, forks, flushed, requests, engine };
}

describe("SurfaceCompositionService.deriveForRoute", () => {
	it("traces the route on a forked EM and persists the composition", async () => {
		const { service, route, forks, flushed, requests } = makeService({ route: { activity: "cycle" } });

		await service.deriveForRoute(5);

		expect(forks).toHaveLength(1);
		expect(requests).toEqual([
			{
				shape: {
					// Stored geometry is [lng, lat]; the trace wants { lat, lon }.
					points: line(3).map(([lon, lat]) => ({ lat, lon })),
				},
				// A points shape is map-snapped inside the adapter (#545).
				costing: { costing: "bicycle" },
				attributes: ["surface", "length", "shapeIndices"],
			},
		]);
		expect(route?.surfaceComposition).toEqual({
			meters: { paved: 1000, compacted: 0, unpaved: 500, path: 0 },
			total: 1500,
			shape: "matched-shape",
			segments: [
				{ surface: "paved", begin: 0, end: 1, distanceStartMeters: 0, distanceEndMeters: 1000 },
				{ surface: "unpaved", begin: 1, end: 2, distanceStartMeters: 1000, distanceEndMeters: 1500 },
			],
		} as never);
		expect(flushed).toEqual([route as Route]);
	});

	it("traces walking activities with pedestrian costing", async () => {
		const { service, requests } = makeService({ route: { activity: "walk" } });
		await service.deriveForRoute(5);
		expect(requests[0].costing).toEqual({ costing: "pedestrian" });
	});

	it("treats a route without an activity as a cycle route", async () => {
		const { service, requests } = makeService({ route: { activity: undefined } });
		await service.deriveForRoute(5);
		expect(requests[0].costing).toEqual({ costing: "bicycle" });
	});

	it("downsamples long geometry to at most 1500 trace points", async () => {
		const { service, requests } = makeService({ route: { geometry: line(4000) } });
		await service.deriveForRoute(5);
		const points = (requests[0].shape as { points: unknown[] }).points;
		expect(points.length).toBeLessThanOrEqual(1500);
		expect(points[0]).toEqual({ lat: 51, lon: 3.7 });
	});

	it("skips a missing route and routes with fewer than two points, without tracing", async () => {
		for (const route of [null, { geometry: undefined }, { geometry: line(1) }]) {
			const harness = makeService({ route });
			await harness.service.deriveForRoute(5);
			expect(harness.requests).toEqual([]);
			expect(harness.flushed).toEqual([]);
		}
	});

	it("leaves the column alone when the trace yields no composition", async () => {
		const harness = makeService();
		harness.engine.traceEdgesHandler = () => ({ edges: [] });

		await harness.service.deriveForRoute(5);

		expect(harness.route?.surfaceComposition).toBeUndefined();
		expect(harness.flushed).toEqual([]);
	});

	it("resolves without throwing when the engine, lookup or flush fails", async () => {
		const engineDown = makeService();
		engineDown.engine.traceEdgesHandler = () => {
			throw new Error("valhalla down");
		};
		await expect(engineDown.service.deriveForRoute(5)).resolves.toBeUndefined();
		expect(engineDown.route?.surfaceComposition).toBeUndefined();

		await expect(makeService({ findFails: true }).service.deriveForRoute(5)).resolves.toBeUndefined();
		await expect(makeService({ flushFails: true }).service.deriveForRoute(5)).resolves.toBeUndefined();
	});
});
