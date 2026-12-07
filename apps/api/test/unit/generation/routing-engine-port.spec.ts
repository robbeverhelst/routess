import { beforeEach, describe, expect, it } from "bun:test";

import { type Coordinate, encodePolyline6, RoutingBusy, valhallaCostingFromPreferences } from "@routess/core";
import { RoutingEnginePort } from "src/generation/routing-engine-port";
import {
	type EngineLocation,
	RoutingNoPathError,
	RoutingShedError,
	RoutingUpstreamError,
} from "src/routing/routing-engine";

import { FakeRoutingEngine } from "../../fixtures/mocks/fake-routing-engine";

// The Adapter between core's RoutingPort and the RoutingEngine: request
// shapes and error mapping. What the pipeline does with them is core's test.

const GHENT: Coordinate = [3.7174, 51.0543];
const VIA: Coordinate = [3.75, 51.07];
const COSTING = valhallaCostingFromPreferences("cycle", {
	surfacePreference: "mixed",
	avoidFerries: true,
	avoidHighways: false,
});

describe("RoutingEnginePort", () => {
	let engine: FakeRoutingEngine;
	let port: RoutingEnginePort;

	beforeEach(() => {
		engine = new FakeRoutingEngine();
		port = new RoutingEnginePort(engine, COSTING);
	});

	it("routes start and end as `break` and every via as `through`", async () => {
		let seen: EngineLocation[] = [];
		engine.routeHandler = (locations) => {
			seen = locations;
			return { legs: [{ lengthKm: 1, timeS: 60 }], locations: [] };
		};
		await port.route(GHENT, [VIA, VIA], GHENT);
		expect(seen.map((l) => l.type)).toEqual(["break", "through", "through", "break"]);
		expect(seen[1]).toEqual({ lat: VIA[1], lon: VIA[0], type: "through" });
	});

	it("answers a missing path with null", async () => {
		engine.routeHandler = () => {
			throw new RoutingNoPathError();
		};
		expect(await port.route(GHENT, [VIA], GHENT)).toBeNull();
	});

	it("turns a shed call into RoutingBusy on every method", async () => {
		const shed = () => {
			throw new RoutingShedError();
		};
		engine.locateHandler = shed;
		engine.routeHandler = shed;
		engine.traceEdgesHandler = shed;
		engine.isochroneHandler = shed;
		await expect(port.locate([{ lat: 1, lon: 2 }])).rejects.toBeInstanceOf(RoutingBusy);
		await expect(port.route(GHENT, [VIA], GHENT)).rejects.toBeInstanceOf(RoutingBusy);
		await expect(port.traceEdges("abc")).rejects.toBeInstanceOf(RoutingBusy);
		await expect(port.isochrone(GHENT, 10)).rejects.toBeInstanceOf(RoutingBusy);
	});

	it("lets any other engine error through unchanged", async () => {
		const upstream = new RoutingUpstreamError("Valhalla timed out", 503);
		engine.routeHandler = () => {
			throw upstream;
		};
		await expect(port.route(GHENT, [VIA], GHENT)).rejects.toBe(upstream);
	});

	it("traces walk-or-snap with the generation attributes and places edge midpoints on the matched shape", async () => {
		const matched: Coordinate[] = [GHENT, [3.72, 51.055], [3.73, 51.06], VIA];
		engine.traceEdgesHandler = (request) => {
			expect(request.match).toBe("walk-or-snap");
			expect(request.shape).toEqual({ polyline: "shape" });
			expect(request.attributes).toContain("bicycleNetwork");
			return {
				shape: encodePolyline6(matched),
				edges: [
					{ wayId: 7, lengthKm: 0.5, surface: "gravel", beginShapeIndex: 0, endShapeIndex: 3, onBikeNetwork: true },
					{ wayId: 8 },
				],
			};
		};
		const [first, second] = await port.traceEdges("shape");
		expect(first.wayId).toBe(7);
		expect(first.onBikeNetwork).toBe(true);
		expect(first.midpoint?.[0]).toBeCloseTo(matched[1][0], 5);
		expect(second).toMatchObject({ wayId: 8, lengthKm: 0, onBikeNetwork: false, midpoint: undefined });
	});

	it("locates and isochrones with the generation's costing", async () => {
		const costings: unknown[] = [];
		engine.locateHandler = (points, costing) => {
			costings.push(costing);
			return points.map(() => ({ edges: [] }));
		};
		engine.isochroneHandler = (_point, costing) => {
			costings.push(costing);
			return [];
		};
		await port.locate([{ lat: 1, lon: 2, radiusM: 500 }]);
		await port.isochrone(GHENT, 10);
		expect(costings).toEqual([COSTING, COSTING]);
	});
});
