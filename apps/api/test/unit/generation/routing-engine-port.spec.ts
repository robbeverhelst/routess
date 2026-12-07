import { beforeEach, describe, expect, it } from "bun:test";

import {
	type Coordinate,
	destinationPoint,
	encodePolyline6,
	type GenerationInput,
	INACTIVE_ANCHORS,
	RoutingBusy,
	runGeneration,
	valhallaCostingFromPreferences,
} from "@routess/core";
import type { CacheService } from "src/cache/cache.service";
import { RoutingEnginePort } from "src/generation/routing-engine-port";
import {
	type EngineLocation,
	RoutingNoPathError,
	RoutingShedError,
	RoutingUpstreamError,
} from "src/routing/routing-engine";
import { ValhallaEngine } from "src/routing/valhalla-engine";
import type { ValhallaHttp } from "src/routing/valhalla-http";

import { FakeRoutingEngine } from "../../fixtures/mocks/fake-routing-engine";

// The Adapter between core's RoutingPort and the RoutingEngine: request
// shapes and error mapping. What the pipeline decides is core's test; the
// "over Valhalla" block pins what a whole generation asks the provider.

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
					{ wayId: 7, lengthKm: 0.5, surface: "unpaved", beginShapeIndex: 0, endShapeIndex: 3, onBikeNetwork: true },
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

// Valhalla's wire format behind the real ValhallaEngine: /locate echoes every
// point as snapped onto a residential road, /route answers a circular 30km
// loop, /trace_attributes a clean loop of 24 distinct ways. Tests override
// one handler per scenario; `calls` records the paths hit.
type Body = { locations: { lat: number; lon: number; type?: string; radius?: number }[] };

const roadEdge = (lat: number, lon: number, extra: Record<string, unknown> = {}) => ({
	correlated_lat: lat,
	correlated_lon: lon,
	distance: 5,
	outbound_reach: 50,
	inbound_reach: 50,
	edge: { classification: { classification: "residential", use: "road" } },
	...extra,
});

class FakeValhallaHttp {
	calls: string[] = [];
	bodies: { path: string; body: Body }[] = [];
	locateHandler = (body: Body): unknown => body.locations.map((loc) => ({ edges: [roadEdge(loc.lat, loc.lon)] }));
	routeHandler = (body: Body): unknown => {
		const center = body.locations[0];
		const loop: Coordinate[] = [];
		for (let deg = 0; deg < 360; deg += 15)
			loop.push(destinationPoint([center.lon, center.lat], deg, 30 / (2 * Math.PI)));
		loop.push(loop[0]);
		return { trip: { legs: [{ shape: encodePolyline6(loop), summary: { length: 30, time: 5400 } }] } };
	};
	traceHandler = (): unknown => ({
		edges: Array.from({ length: 24 }, (_, i) => ({
			way_id: 100 + i,
			surface: "paved",
			length: 30 / 24,
			begin_heading: (i * 15) % 360,
			end_heading: (i * 15 + 10) % 360,
		})),
	});

	post(path: string, body: unknown): Promise<unknown> {
		this.calls.push(path);
		this.bodies.push({ path, body: body as Body });
		if (path === "/locate") return Promise.resolve(this.locateHandler(body as Body));
		if (path === "/route") return Promise.resolve(this.routeHandler(body as Body));
		if (path === "/trace_attributes") return Promise.resolve(this.traceHandler());
		return Promise.reject(new Error(`unexpected path ${path}`));
	}
}

// No caching: the fake answers identical requests differently per scenario.
const NO_CACHE = {
	hashKey: () => "",
	getOrSet: <T>(_cache: string, _key: string, _ttl: number, loader: () => Promise<T>) => loader(),
} as unknown as CacheService;

describe("RoutingEnginePort over Valhalla", () => {
	const LOOP: GenerationInput = { start: GHENT, targetDistanceKm: 30, heading: "any", surfacePreference: "mixed" };
	let http: FakeValhallaHttp;
	let port: RoutingEnginePort;

	beforeEach(() => {
		http = new FakeValhallaHttp();
		port = new RoutingEnginePort(new ValhallaEngine(http as unknown as ValhallaHttp, NO_CACHE), COSTING);
	});

	it("asks Valhalla 17 times for Heading any: one /locate, then a /route and a /trace_attributes per bearing", async () => {
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toBeNull();
		expect(http.calls).toHaveLength(17);
		expect(http.calls.filter((p) => p === "/locate")).toHaveLength(1);
		expect(http.calls.filter((p) => p === "/route")).toHaveLength(8);
		expect(http.calls.filter((p) => p === "/trace_attributes")).toHaveLength(8);
		expect(outcome.engineCalls).toBe(17);
	});

	it("asks Valhalla 11 times for a compass Heading", async () => {
		await runGeneration({ ...LOOP, heading: "north" }, INACTIVE_ANCHORS, port);
		expect(http.calls).toHaveLength(11);
	});

	it("sends start and end as `break` and every via as `through`", async () => {
		await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		const routes = http.bodies.filter((b) => b.path === "/route");
		expect(routes.length).toBeGreaterThan(0);
		for (const { body } of routes) {
			const types = body.locations.map((l) => l.type);
			expect(types[0]).toBe("break");
			expect(types.at(-1)).toBe("break");
			for (const type of types.slice(1, -1)) expect(type).toBe("through");
		}
	});

	it("snaps vias past Valhalla's driveways and dead-end stubs to the nearest real road", async () => {
		// Per via, the nearest edges are a driveway and a low-reach stub, both
		// far away (which would fail the snap-distance guard); only the road
		// stays at the requested point.
		http.locateHandler = (body) =>
			body.locations.map((loc, i) => ({
				edges:
					i === 0
						? [roadEdge(loc.lat, loc.lon)]
						: [
								roadEdge(loc.lat + 0.5, loc.lon, {
									distance: 3,
									edge: { classification: { classification: "service_other", use: "driveway" } },
								}),
								roadEdge(loc.lat + 0.5, loc.lon, { distance: 8, outbound_reach: 2 }),
								roadEdge(loc.lat, loc.lon, { distance: 20 }),
							],
			}));
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toBeNull();
		expect(outcome.candidates.length).toBeGreaterThan(0);
	});

	it("widens the via search and nudges vias onto Valhalla's gravel edges for an unpaved preference", async () => {
		// Each via has tarmac at the requested point and gravel 0.001° north.
		const requestedViaLats = new Set<number>();
		http.locateHandler = (body) =>
			body.locations.map((loc, i) => {
				if (i > 0) requestedViaLats.add(loc.lat);
				const paved = roadEdge(loc.lat, loc.lon, {
					edge: { classification: { classification: "residential", use: "road", surface: "paved" } },
				});
				const gravel = roadEdge(loc.lat + 0.001, loc.lon, {
					distance: 120,
					edge: { classification: { classification: "unclassified", use: "track", surface: "gravel" } },
				});
				return { edges: i === 0 ? [paved] : [paved, gravel] };
			});

		const outcome = await runGeneration({ ...LOOP, surfacePreference: "unpaved" }, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toBeNull();

		// The start snaps nearest (no radius); vias search the nudge radius.
		const locate = http.bodies.find((b) => b.path === "/locate")?.body.locations ?? [];
		expect(locate[0].radius).toBeUndefined();
		for (const loc of locate.slice(1)) expect(loc.radius).toBe(500);

		// Every via of the first route sits on the gravel edge.
		const firstRoute = http.bodies.find((b) => b.path === "/route")?.body.locations ?? [];
		const vias = firstRoute.filter((l) => l.type === "through");
		expect(vias.length).toBeGreaterThan(0);
		for (const via of vias) {
			expect([...requestedViaLats].some((lat) => Math.abs(via.lat - (lat + 0.001)) < 1e-9)).toBe(true);
		}
	});
});
