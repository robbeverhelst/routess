import { afterEach, describe, expect, it } from "bun:test";

import { UNKNOWN_SURFACE_BUCKET } from "@routess/core";

import { CacheService } from "../cache/cache.service";
import type { AppConfig } from "../config/app-config";
import type { MetricsService } from "../telemetry/metrics.service";
import type { RouteRequestDto } from "./dto/route.dto";
import {
	type EdgeTrace,
	type EdgeTraceRequest,
	type EngineCosting,
	type EngineLocation,
	type EngineRoute,
	RoutingEngine,
	RoutingNoPathError,
} from "./routing-engine";
import { RoutingService, traceSurface } from "./routing.service";
import { ValhallaEngine } from "./valhalla-engine";
import { ValhallaHttp } from "./valhalla-http";

const originalFetch = globalThis.fetch;

// Real in-memory CacheService (Redis disabled) so these tests exercise the
// actual caching integration: a second identical call must not hit Valhalla.
function makeService(): { service: RoutingService; fetchCalls: () => number } {
	const config = { routing: { valhallaUrl: "http://valhalla.test" }, cache: { redisUrl: "" } } as AppConfig;
	const metrics = {
		recordExternalRequest: () => undefined,
		recordProviderCall: () => undefined,
		recordCacheEvent: () => undefined,
	} as unknown as MetricsService;
	const cache = new CacheService(config, metrics);
	const service = new RoutingService(new ValhallaEngine(new ValhallaHttp(config, metrics), cache));
	return { service, fetchCalls: () => calls };
}

let calls = 0;
function stubFetch(body: unknown): void {
	calls = 0;
	globalThis.fetch = (async () => {
		calls++;
		return new Response(JSON.stringify(body), { status: 200 });
	}) as unknown as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("RoutingService caching", () => {
	it("serves a repeated trace_attributes request from cache (one Valhalla call)", async () => {
		const { service, fetchCalls } = makeService();
		stubFetch({ edges: [{ surface: "paved", length: 1 }], shape: "abc" });
		const req = { costing: "bicycle" as const, shape: [{ lat: 1, lon: 2 }] };

		const first = await service.traceAttributes(req);
		const second = await service.traceAttributes(req);

		expect(second).toEqual(first);
		expect(fetchCalls()).toBe(1);
	});

	it("re-fetches trace_attributes when the shape differs", async () => {
		const { service, fetchCalls } = makeService();
		stubFetch({ edges: [{ surface: "paved", length: 1 }], shape: "abc" });

		await service.traceAttributes({ costing: "bicycle", shape: [{ lat: 1, lon: 2 }] });
		await service.traceAttributes({ costing: "bicycle", shape: [{ lat: 9, lon: 9 }] });

		expect(fetchCalls()).toBe(2);
	});
});

// A RoutingEngine double for the DTO translation: records what the service
// asks for and answers with whatever the test hands it.
function makeEngine(answer: { route?: () => EngineRoute; trace?: () => EdgeTrace } = {}) {
	const routeCalls: Array<{ locations: EngineLocation[]; costing: EngineCosting }> = [];
	const traceCalls: EdgeTraceRequest[] = [];
	const engine = {
		route: async (locations: EngineLocation[], costing: EngineCosting) => {
			routeCalls.push({ locations, costing });
			return answer.route ? answer.route() : { legs: [], locations: [] };
		},
		traceEdges: async (request: EdgeTraceRequest) => {
			traceCalls.push(request);
			return answer.trace ? answer.trace() : { edges: [] };
		},
	} as unknown as RoutingEngine;
	return { engine, routeCalls, traceCalls };
}

const PREFS = { surfacePreference: "mixed", avoidFerries: false, avoidHighways: false } as const;

function routeRequest(fields: Partial<RouteRequestDto> = {}): RouteRequestDto {
	return {
		activity: "cycle",
		preferences: { ...PREFS },
		locations: [
			{ lat: 51.05, lon: 3.72 },
			{ lat: 51.1, lon: 3.8 },
		],
		...fields,
	} as RouteRequestDto;
}

describe("traceSurface", () => {
	it("asks for surface, length and shape indices and keeps the adapter's classified surface", async () => {
		const { engine, traceCalls } = makeEngine({
			trace: () => ({
				edges: [
					{ surface: "unpaved", osmSurface: "gravel", lengthKm: 0.4, beginShapeIndex: 0, endShapeIndex: 3, wayId: 9 },
					{},
				],
				shape: "encoded",
			}),
		});

		const result = await traceSurface(engine, [{ lat: 1, lon: 2 }], "pedestrian");

		expect(traceCalls).toEqual([
			{
				shape: { points: [{ lat: 1, lon: 2 }] },
				costing: { costing: "pedestrian" },
				attributes: ["surface", "length", "shapeIndices"],
			},
		]);
		expect(result).toEqual({
			edges: [
				{ surface: "unpaved", osmSurface: "gravel", lengthKm: 0.4, beginShapeIndex: 0, endShapeIndex: 3 },
				{
					surface: UNKNOWN_SURFACE_BUCKET,
					osmSurface: undefined,
					lengthKm: undefined,
					beginShapeIndex: undefined,
					endShapeIndex: undefined,
				},
			],
			shape: "encoded",
		});
	});

	it("traceAttributes keeps the provider's surface label on its wire (ADR 0021)", async () => {
		const { engine } = makeEngine({
			trace: () => ({
				edges: [{ surface: "unpaved", osmSurface: "gravel", lengthKm: 0.4, beginShapeIndex: 0, endShapeIndex: 3 }],
				shape: "encoded",
			}),
		});

		const result = await new RoutingService(engine).traceAttributes({
			shape: [{ lat: 1, lon: 2 }],
			costing: "bicycle",
		} as never);

		expect(result).toEqual({
			edges: [{ surface: "gravel", length: 0.4, begin_shape_index: 0, end_shape_index: 3 }],
			shape: "encoded",
		});
	});
});

describe("RoutingService.route", () => {
	it("translates the activity and preferences into engine costing and keeps only lat/lon", async () => {
		const { engine, routeCalls } = makeEngine();
		const service = new RoutingService(engine);

		await service.route(
			routeRequest({
				preferences: { surfacePreference: "unpaved", avoidFerries: true, avoidHighways: true },
				locations: [{ lat: 51.05, lon: 3.72, extra: "dropped" } as never, { lat: 51.1, lon: 3.8 }],
			}),
		);

		expect(routeCalls).toHaveLength(1);
		expect(routeCalls[0].locations).toEqual([
			{ lat: 51.05, lon: 3.72 },
			{ lat: 51.1, lon: 3.8 },
		]);
		expect(routeCalls[0].costing).toEqual({
			costing: "bicycle",
			costing_options: {
				bicycle: { use_ferry: 0, use_roads: 0.2, use_tracks: 1, avoid_bad_surfaces: 0, bicycle_type: "Mountain" },
			},
		});
	});

	it("passes the walking speed into pedestrian costing", async () => {
		const { engine, routeCalls } = makeEngine();
		await new RoutingService(engine).route(routeRequest({ activity: "walk", walkingSpeedKmh: 6 }));

		const costing = routeCalls[0].costing as {
			costing: string;
			costing_options: { pedestrian: { walking_speed?: number } };
		};
		expect(costing.costing).toBe("pedestrian");
		expect(costing.costing_options.pedestrian.walking_speed).toBe(6);
	});

	it("maps legs to shape + summary and drops legs without a shape", async () => {
		const { engine } = makeEngine({
			route: () => ({
				legs: [
					{ shape: "leg-a", lengthKm: 1.5, timeS: 300 },
					{ lengthKm: 2, timeS: 400 },
					{ shape: "leg-c", lengthKm: 0.5, timeS: 90 },
				],
				locations: [
					{ lat: 51.05, lon: 3.72, originalIndex: 0 },
					{ lat: 51.1, lon: 3.8 },
				],
			}),
		});

		const response = await new RoutingService(engine).route(routeRequest());

		expect(response).toEqual({
			legs: [
				{ shape: "leg-a", summary: { length: 1.5, time: 300 } },
				{ shape: "leg-c", summary: { length: 0.5, time: 90 } },
			],
			locations: [
				{ lat: 51.05, lon: 3.72, original_index: 0 },
				{ lat: 51.1, lon: 3.8, original_index: undefined },
			],
		});
	});

	it("rethrows a no-path error unchanged", async () => {
		const noPath = new RoutingNoPathError("no trip between these points");
		const { engine } = makeEngine({
			route: () => {
				throw noPath;
			},
		});

		await expect(new RoutingService(engine).route(routeRequest())).rejects.toBe(noPath);
	});

	it("rethrows any other engine error unchanged", async () => {
		const failure = new Error("upstream down");
		const { engine } = makeEngine({
			route: () => {
				throw failure;
			},
		});

		await expect(new RoutingService(engine).route(routeRequest())).rejects.toBe(failure);
	});
});
