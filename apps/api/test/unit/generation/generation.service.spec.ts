import { beforeEach, describe, expect, it } from "bun:test";

import { EventEmitter2 } from "@nestjs/event-emitter";
import {
	type Coordinate,
	decodePolyline6,
	destinationPoint,
	encodePolyline6,
	type GenerationAnchor,
	loopRadiusKm,
} from "@routess/core";
import type { GenerateRequestDto } from "src/generation/dto/generate.dto";
import { GenerationService } from "src/generation/generation.service";
import type { NodeNetworksService } from "src/generation/node-networks.service";
import { type EngineLocation, RoutingNoPathError, RoutingShedError, type TracedEdge } from "src/routing/routing-engine";
import { ROUTE_GENERATION_COMPLETED, type RouteGenerationCompletedEvent } from "src/telemetry/domain-events";

import { FakeRoutingEngine } from "../../fixtures/mocks/fake-routing-engine";

// GenerationService as the Adapter around core's runGeneration: the anchors
// stage it fills, the response and telemetry it maps, and the 503 a busy
// engine becomes. The pipeline's decisions are tested in
// packages/core/src/generation/*.test.ts; the Valhalla requests a generation
// makes in test/unit/generation/routing-engine-port.spec.ts.

const GHENT: Coordinate = [3.7174, 51.0543];

const REQUEST: GenerateRequestDto = {
	start: { lat: GHENT[1], lon: GHENT[0] },
	activity: "cycle",
	targetDistanceKm: 30,
	heading: "any",
	preferences: { surfacePreference: "mixed", avoidFerries: true, avoidHighways: false },
};

function circleLoop(center: Coordinate, distanceKm: number): string {
	const loop: Coordinate[] = [];
	for (let deg = 0; deg < 360; deg += 15) loop.push(destinationPoint(center, deg, distanceKm / (2 * Math.PI)));
	loop.push(loop[0]);
	return encodePolyline6(loop);
}

const circleRoute = (locations: EngineLocation[]) => ({
	legs: [{ shape: circleLoop([locations[0].lon, locations[0].lat], 30), lengthKm: 30, timeS: 5400 }],
	locations: [],
});

/** Every trace rides distinct ways, so candidates stay diverse. */
function diverseTraces(engine: FakeRoutingEngine, edge: (i: number) => Partial<TracedEdge> = () => ({})) {
	let trace = 0;
	engine.traceEdgesHandler = () => {
		trace++;
		return {
			edges: Array.from({ length: 24 }, (_, i) => ({
				wayId: trace * 1000 + i,
				surface: "paved",
				lengthKm: 30 / 24,
				beginHeadingDeg: (i * 15) % 360,
				endHeadingDeg: (i * 15 + 10) % 360,
				...edge(i),
			})),
		};
	};
}

// Fake node tiles: an empty pool by default (out of coverage); tests place
// Nodes explicitly.
class FakeNodeNetworks {
	pool: GenerationAnchor[] = [];

	anchorsForBbox(): Promise<GenerationAnchor[]> {
		return Promise.resolve(this.pool);
	}
}

describe("GenerationService", () => {
	let engine: FakeRoutingEngine;
	let nodes: FakeNodeNetworks;
	let service: GenerationService;
	let events: RouteGenerationCompletedEvent[];

	beforeEach(() => {
		engine = new FakeRoutingEngine();
		engine.routeHandler = circleRoute;
		diverseTraces(engine);
		nodes = new FakeNodeNetworks();
		const emitter = new EventEmitter2();
		events = [];
		emitter.on(ROUTE_GENERATION_COMPLETED, (event: RouteGenerationCompletedEvent) => {
			events.push(event);
		});
		service = new GenerationService(engine, nodes as unknown as NodeNetworksService, emitter);
	});

	it("maps up to 3 diverse candidates to the response and reports the generation", async () => {
		const response = await service.generate(REQUEST);

		expect(response.failure).toBeUndefined();
		expect(response.candidates).toHaveLength(3);
		const best = response.candidates[0];
		expect(best.overlapPct).toBe(0);
		expect(best.lowQuality).toBe(false);
		expect(best.distanceKm).toBe(30);
		expect(best.durationSeconds).toBe(5400);
		expect(best.viaPoints).toHaveLength(3);
		expect(best.shape.length).toBeGreaterThan(10);
		expect(best.surfaceMetersByBucket).toEqual({ paved: 30000, compacted: 0, unpaved: 0, path: 0 });
		expect(best.networkFitPct).toBeUndefined();

		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			outcome: "succeeded",
			activity: "cycle",
			candidateCount: 3,
			bestOverlapPct: 0,
			usedIsochroneFallback: false,
			// 1 locate + 8 routes + 8 traces.
			valhallaCalls: 17,
		});
	});

	it("returns via points projected onto the loop geometry", async () => {
		const response = await service.generate(REQUEST);
		const candidate = response.candidates[0];
		const geometry = decodePolyline6(candidate.shape);
		for (const via of candidate.viaPoints) {
			const minKm = Math.min(...geometry.map((g) => Math.hypot((g[0] - via.lon) * 68, (g[1] - via.lat) * 111)));
			expect(minKm).toBeLessThan(0.05);
		}
	});

	it("reports a failure code in the response and the telemetry event", async () => {
		engine.locateHandler = (points) => points.map(() => ({ edges: [] }));

		const response = await service.generate(REQUEST);

		expect(response).toEqual({ candidates: [], failure: { code: "start_not_routable" } });
		expect(events[0]).toMatchObject({ outcome: "failed", failureCode: "start_not_routable", valhallaCalls: 1 });
	});

	it("carries the best Overlap of an all-low-quality generation", async () => {
		engine.traceEdgesHandler = () => ({
			edges: [
				{ wayId: 1, surface: "paved", lengthKm: 15, beginHeadingDeg: 90, endHeadingDeg: 90 },
				{ wayId: 1, surface: "paved", lengthKm: 15, beginHeadingDeg: 270, endHeadingDeg: 270 },
			],
		});

		const response = await service.generate(REQUEST);

		expect(response.failure).toEqual({ code: "all_candidates_low_quality", bestOverlapPct: 100 });
		expect(events[0]?.bestOverlapPct).toBe(100);
	});

	it("fails with all_bearings_excluded without calling the engine", async () => {
		const response = await service.generate({ ...REQUEST, excludeBearings: [0, 45, 90, 135, 180, 225, 270, 315] });
		expect(response.failure?.code).toBe("all_bearings_excluded");
		expect(engine.calls).toEqual([]);
		expect(events[0]?.valhallaCalls).toBe(0);
	});

	it("fails an a-to-b without an end with invalid_input, without calling the engine", async () => {
		const response = await service.generate({ ...REQUEST, routeType: "a-to-b", targetDistanceKm: 35 });
		expect(response.failure?.code).toBe("invalid_input");
		expect(engine.calls).toEqual([]);
	});

	it("treats a missing path as an unroutable candidate, then tries the isochrone fallback", async () => {
		engine.routeHandler = () => {
			throw new RoutingNoPathError("No path could be found");
		};

		const response = await service.generate(REQUEST);

		expect(response.failure?.code).toBe("no_candidates_routable");
		expect(engine.calls).toContain("isochrone");
		expect(engine.calls).not.toContain("traceEdges");
	});

	it("reports a rescue by the isochrone fallback", async () => {
		// Fan plans route 3 vias; the frontier's 2-via plans get through.
		engine.routeHandler = (locations) => {
			if (locations.length === 5) throw new RoutingNoPathError();
			return circleRoute(locations);
		};
		engine.isochroneHandler = (point, _costing, km) =>
			Array.from({ length: 37 }, (_, i) => destinationPoint([point.lon, point.lat], i * 10, km));

		const response = await service.generate(REQUEST);

		expect(response.failure).toBeUndefined();
		expect(response.candidates[0].viaPoints).toHaveLength(2);
		expect(events[0]?.usedIsochroneFallback).toBe(true);
	});

	describe("a busy engine", () => {
		it("lets a shed locate escape as routing busy instead of reporting a generation failure", async () => {
			engine.locateHandler = () => {
				throw new RoutingShedError();
			};

			await expect(service.generate(REQUEST)).rejects.toBeInstanceOf(RoutingShedError);
			expect(events).toEqual([]);
		});

		it("reports a shed fan as routing busy, not as no_candidates_routable", async () => {
			engine.routeHandler = () => {
				throw new RoutingShedError();
			};

			await expect(service.generate(REQUEST)).rejects.toBeInstanceOf(RoutingShedError);
		});

		it("still returns the candidates that routed when only some calls were shed", async () => {
			let calls = 0;
			engine.routeHandler = (locations) => {
				calls++;
				if (calls % 2 === 0) throw new RoutingShedError();
				return circleRoute(locations);
			};

			const response = await service.generate(REQUEST);

			expect(response.failure).toBeUndefined();
			expect(response.candidates.length).toBeGreaterThan(0);
		});

		it("keeps the fan's candidates when only the surface wave is shed", async () => {
			// The fan crosses one gravel run (3 of 24 edges): a poor unpaved fit, so
			// the wave anchors a candidate on that run's midpoint.
			const tracedShape = circleLoop(GHENT, 30);
			const gravelMidpoints = decodePolyline6(tracedShape).slice(0, 4);
			engine.traceEdgesHandler = () => ({
				shape: tracedShape,
				edges: Array.from({ length: 24 }, (_, i) => ({
					wayId: i,
					surface: i < 3 ? "unpaved" : "paved",
					lengthKm: 30 / 24,
					beginShapeIndex: i,
					endShapeIndex: i + 1,
					onBikeNetwork: true,
				})),
			});
			let waveCalls = 0;
			engine.routeHandler = (locations) => {
				const anchored = locations.some((l) => gravelMidpoints.some(([lon, lat]) => lon === l.lon && lat === l.lat));
				if (anchored) {
					waveCalls++;
					throw new RoutingShedError();
				}
				return circleRoute(locations);
			};

			const response = await service.generate({
				...REQUEST,
				preferences: { ...REQUEST.preferences, surfacePreference: "unpaved" },
			});

			expect(waveCalls).toBeGreaterThan(0);
			expect(response.failure).toBeUndefined();
			expect(response.candidates.length).toBeGreaterThan(0);
		});
	});

	describe("anchors stage (generation v2, ADR-0037)", () => {
		// A Node within snap range of every fan via: one ring of Nodes at the
		// via radius around the start, denser than the fan's bearing spacing.
		const nodeRing = (): GenerationAnchor[] => {
			const radius = loopRadiusKm(REQUEST.targetDistanceKm);
			const ring: GenerationAnchor[] = [];
			for (let deg = 0; deg < 360; deg += 10) {
				ring.push({ coordinate: destinationPoint(GHENT, deg, 2 * radius), ref: String(deg / 10 + 1) });
				ring.push({ coordinate: destinationPoint(GHENT, deg, radius), ref: String(deg / 10 + 100) });
			}
			return ring;
		};

		it("snaps vias onto Nodes and reports refs + NetworkFit for cycle", async () => {
			nodes.pool = nodeRing();
			diverseTraces(engine, (i) => ({ onBikeNetwork: i % 2 === 1 }));

			const response = await service.generate({ ...REQUEST, preferNodeNetworks: true });
			expect(response.failure).toBeUndefined();
			const best = response.candidates[0];
			expect(best.viaPoints.some((via) => via.ref !== undefined)).toBe(true);
			// Half the traced length is network-flagged.
			expect(best.networkFitPct).toBe(50);
			expect(events[0]?.bestNetworkFitPct).toBe(50);
		});

		it("measures walk NetworkFit by anchored vias, not edges", async () => {
			nodes.pool = nodeRing();

			const response = await service.generate({ ...REQUEST, activity: "walk", preferNodeNetworks: true });
			expect(response.failure).toBeUndefined();
			const best = response.candidates[0];
			const anchored = best.viaPoints.filter((via) => via.ref !== undefined).length;
			expect(best.networkFitPct).toBe(Math.round((anchored / best.viaPoints.length) * 100));
		});

		it("degrades silently to v1 behaviour out of coverage", async () => {
			nodes.pool = [];

			const response = await service.generate({ ...REQUEST, preferNodeNetworks: true });
			expect(response.failure).toBeUndefined();
			expect(response.candidates.length).toBe(3);
			expect(response.candidates[0].networkFitPct).toBeUndefined();
			expect(response.candidates[0].viaPoints.every((via) => via.ref === undefined)).toBe(true);
		});

		it("injects a must-pass anchor as a via in every candidate", async () => {
			const landmark = destinationPoint(GHENT, 90, 3);

			const response = await service.generate({
				...REQUEST,
				anchors: [{ lat: landmark[1], lon: landmark[0], name: "Kasteel", required: true }],
			});
			expect(response.failure).toBeUndefined();
			for (const candidate of response.candidates) {
				expect(candidate.viaPoints).toHaveLength(4);
				expect(candidate.viaPoints.some((via) => via.name === "Kasteel")).toBe(true);
			}
		});

		it("rejects a must-pass anchor the loop cannot plausibly reach", async () => {
			const faraway = destinationPoint(GHENT, 90, 100);

			const response = await service.generate({
				...REQUEST,
				anchors: [{ lat: faraway[1], lon: faraway[0], required: true }],
			});
			expect(response.candidates).toEqual([]);
			expect(response.failure?.code).toBe("invalid_input");
			expect(engine.calls).toEqual([]);
		});

		it("ignores pool anchors out of snap range instead of distorting the loop", async () => {
			const faraway = destinationPoint(GHENT, 0, 80);

			const response = await service.generate({
				...REQUEST,
				anchors: [{ lat: faraway[1], lon: faraway[0], ref: "999" }],
			});
			expect(response.failure).toBeUndefined();
			expect(response.candidates[0].viaPoints.every((via) => via.ref === undefined)).toBe(true);
		});
	});
});
