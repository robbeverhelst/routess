import { afterEach, describe, expect, it } from "bun:test";

import { PbfWriter } from "pbf";

import { CacheService } from "../cache/cache.service";
import type { AppConfig } from "../config/app-config";
import type { MetricsService } from "../telemetry/metrics.service";
import { type NodeBbox, nodeKindForActivity, NodeNetworksService } from "./node-networks.service";

// NodeNetworksService against a stubbed fetch serving TileJSON and real
// Mapbox Vector Tiles encoded below, with the in-memory CacheService.

const TILEJSON_URL = "https://tiles.test/nodes.json";
const TEMPLATE = "https://tiles.test/nodes/{z}/{x}/{y}.mvt";
const EXTENT = 4096;

// A small bbox around Ghent: one tile at zoom 11.
const GHENT: NodeBbox = { minLon: 3.7, minLat: 51.04, maxLon: 3.74, maxLat: 51.06 };

const tileX = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
const tileY = (lat: number, z: number) => {
	const rad = (lat * Math.PI) / 180;
	return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
};

interface TileFeature {
	type?: 1 | 2;
	lon: number;
	lat: number;
	properties: Record<string, string | number | boolean>;
}

// Minimal MVT encoder: one `node_network` layer (or `layerName`) of point
// features, enough for VectorTile to decode them back.
function encodeTile(z: number, x: number, y: number, features: TileFeature[], layerName = "node_network"): Uint8Array {
	const keys: string[] = [];
	const values: Array<string | number | boolean> = [];
	const index = <T>(list: T[], value: T) => {
		const at = list.indexOf(value);
		if (at >= 0) return at;
		list.push(value);
		return list.length - 1;
	};
	const encoded = features.map((f) => {
		const px = Math.round((tileX(f.lon, z) - x) * EXTENT);
		const py = Math.round((tileY(f.lat, z) - y) * EXTENT);
		const tags = Object.entries(f.properties).flatMap(([k, v]) => [index(keys, k), index(values, v)]);
		const zigzag = (n: number) => (n << 1) ^ (n >> 31);
		const geometry =
			f.type === 2
				? [9, zigzag(px), zigzag(py), 10, zigzag(10), zigzag(10)] // MoveTo + LineTo
				: [9, zigzag(px), zigzag(py)]; // MoveTo(1)
		return { type: f.type ?? 1, tags, geometry };
	});

	const pbf = new PbfWriter();
	pbf.writeMessage(
		3,
		(_: unknown, layer: PbfWriter) => {
			layer.writeVarintField(15, 2);
			layer.writeStringField(1, layerName);
			for (const feature of encoded) {
				layer.writeMessage(
					2,
					(__: unknown, out: PbfWriter) => {
						out.writePackedVarint(2, feature.tags);
						out.writeVarintField(3, feature.type);
						out.writePackedVarint(4, feature.geometry);
					},
					null,
				);
			}
			for (const key of keys) layer.writeStringField(3, key);
			for (const value of values) {
				layer.writeMessage(
					4,
					(__: unknown, out: PbfWriter) => {
						if (typeof value === "string") out.writeStringField(1, value);
						else if (typeof value === "boolean") out.writeBooleanField(7, value);
						else out.writeVarintField(5, value);
					},
					null,
				);
			}
			layer.writeVarintField(5, EXTENT);
		},
		null,
	);
	return pbf.finish();
}

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

type Handler = (url: string) => Response | Promise<Response>;

function stubFetch(handler: Handler): string[] {
	const urls: string[] = [];
	globalThis.fetch = (async (url: string | URL) => {
		urls.push(String(url));
		return handler(String(url));
	}) as unknown as typeof fetch;
	return urls;
}

function tileJson(tiles: string[] | null = [TEMPLATE]): Response {
	return new Response(JSON.stringify(tiles ? { tiles } : {}), { status: 200 });
}

function makeService(nodeTilesUrl = TILEJSON_URL): NodeNetworksService {
	const config = { routing: { nodeTilesUrl }, cache: { redisUrl: "" } } as AppConfig;
	const metrics = { recordCacheEvent: () => undefined } as unknown as MetricsService;
	return new NodeNetworksService(config, new CacheService(config, metrics));
}

// Serves TileJSON plus one tile per z/x/y from `tiles`; anything else 404s.
function serveTiles(tiles: Record<string, TileFeature[]>, layerName?: string): string[] {
	return stubFetch((url) => {
		if (url === TILEJSON_URL) return tileJson();
		const match = url.match(/nodes\/(\d+)\/(\d+)\/(\d+)\.mvt$/);
		const key = match ? `${match[1]}/${match[2]}/${match[3]}` : "";
		const features = tiles[key];
		if (!match || !features) return new Response(null, { status: 404 });
		const [z, x, y] = key.split("/").map(Number);
		return new Response(new Blob([encodeTile(z, x, y, features, layerName) as Uint8Array<ArrayBuffer>]), {
			status: 200,
		});
	});
}

const GHENT_TILE = `11/${Math.floor(tileX(3.72, 11))}/${Math.floor(tileY(51.05, 11))}`;

describe("nodeKindForActivity", () => {
	it("maps cycle to the cycling network and everything else to hiking", () => {
		expect(nodeKindForActivity("cycle")).toBe("cycling");
		expect(nodeKindForActivity("walk")).toBe("hiking");
		expect(nodeKindForActivity("run")).toBe("hiking");
	});
});

describe("NodeNetworksService", () => {
	it("is disabled without a tiles URL and then never fetches", async () => {
		const urls = stubFetch(() => tileJson());
		const service = makeService("");

		expect(service.enabled).toBe(false);
		expect(await service.loadAnchorsForBbox(GHENT, "cycling")).toEqual([]);
		expect(urls).toEqual([]);
	});

	it("decodes the bbox's nodes of the requested kind from the deepest fitting zoom", async () => {
		const urls = serveTiles({
			[GHENT_TILE]: [
				{ lon: 3.71, lat: 51.05, properties: { kind: "cycling", ref: "47" } },
				{ lon: 3.73, lat: 51.045, properties: { kind: "cycling", ref: 52 } },
				{ lon: 3.72, lat: 51.055, properties: { kind: "hiking", ref: "8" } },
			],
		});

		const anchors = await makeService().loadAnchorsForBbox(GHENT, "cycling");

		expect(urls).toEqual([TILEJSON_URL, `https://tiles.test/nodes/${GHENT_TILE}.mvt`]);
		expect(anchors.map((a) => a.ref)).toEqual(["47", "52"]);
		expect(anchors[0].coordinate[0]).toBeCloseTo(3.71, 4);
		expect(anchors[0].coordinate[1]).toBeCloseTo(51.05, 4);

		expect((await makeService().loadAnchorsForBbox(GHENT, "hiking")).map((a) => a.ref)).toEqual(["8"]);
	});

	it("drops nodes outside the bbox, non-point features and features without a usable kind or ref", async () => {
		serveTiles({
			[GHENT_TILE]: [
				{ lon: 3.69, lat: 51.05, properties: { kind: "cycling", ref: "west-of-bbox" } },
				{ lon: 3.72, lat: 51.065, properties: { kind: "cycling", ref: "north-of-bbox" } },
				{ type: 2, lon: 3.72, lat: 51.05, properties: { kind: "cycling", ref: "line" } },
				{ lon: 3.72, lat: 51.05, properties: { kind: "cycling" } },
				{ lon: 3.72, lat: 51.05, properties: { ref: "no-kind" } },
				{ lon: 3.72, lat: 51.05, properties: { kind: "cycling", ref: true } },
				{ lon: 3.72, lat: 51.05, properties: { kind: "cycling", ref: "kept" } },
			],
		});

		const anchors = await makeService().loadAnchorsForBbox(GHENT, "cycling");

		expect(anchors.map((a) => a.ref)).toEqual(["kept"]);
	});

	it("fetches every tile of a bbox spanning several", async () => {
		// Wide enough to need more than one zoom-11 tile, small enough to fit 8.
		const bbox: NodeBbox = { minLon: 3.6, minLat: 51.0, maxLon: 3.85, maxLat: 51.1 };
		const urls = serveTiles({});

		expect(await makeService().loadAnchorsForBbox(bbox, "cycling")).toEqual([]);

		const tileUrls = urls.filter((u) => u !== TILEJSON_URL);
		expect(tileUrls.length).toBeGreaterThan(1);
		expect(tileUrls.length).toBeLessThanOrEqual(8);
		const zooms = new Set(tileUrls.map((u) => u.split("/")[4]));
		expect(zooms.size).toBe(1);
	});

	it("returns nothing without fetching tiles when the bbox needs more than 8 tiles even at zoom 8", async () => {
		const urls = serveTiles({});
		const belgium: NodeBbox = { minLon: 2.5, minLat: 49.5, maxLon: 6.4, maxLat: 51.5 };

		expect(await makeService().loadAnchorsForBbox(belgium, "cycling")).toEqual([]);
		expect(urls).toEqual([TILEJSON_URL]);
	});

	it("returns nothing when the TileJSON lists no tiles", async () => {
		const urls = stubFetch(() => tileJson(null));

		expect(await makeService().loadAnchorsForBbox(GHENT, "cycling")).toEqual([]);
		expect(urls).toEqual([TILEJSON_URL]);
	});

	it("treats 404 and 204 tiles and a tile without the node layer as empty", async () => {
		for (const status of [404, 204]) {
			stubFetch((url) => (url === TILEJSON_URL ? tileJson() : new Response(null, { status })));
			expect(await makeService().loadAnchorsForBbox(GHENT, "cycling")).toEqual([]);
		}

		serveTiles({ [GHENT_TILE]: [{ lon: 3.72, lat: 51.05, properties: { kind: "cycling", ref: "1" } }] }, "roads");
		expect(await makeService().loadAnchorsForBbox(GHENT, "cycling")).toEqual([]);
	});

	it("caches the TileJSON and decoded tiles: a repeat lookup fetches nothing", async () => {
		const urls = serveTiles({
			[GHENT_TILE]: [{ lon: 3.72, lat: 51.05, properties: { kind: "cycling", ref: "1" } }],
		});
		const service = makeService();

		const first = await service.loadAnchorsForBbox(GHENT, "cycling");
		const fetchesAfterFirst = urls.length;
		const second = await service.loadAnchorsForBbox(GHENT, "cycling");

		expect(second).toEqual(first);
		expect(urls.length).toBe(fetchesAfterFirst);
	});

	describe("failures", () => {
		const cases: Array<[string, Handler]> = [
			["TileJSON error status", () => new Response(null, { status: 500 })],
			["tile error status", (url) => (url === TILEJSON_URL ? tileJson() : new Response(null, { status: 503 }))],
			[
				"network failure",
				() => {
					throw new TypeError("fetch failed");
				},
			],
		];

		for (const [name, handler] of cases) {
			it(`loadAnchorsForBbox throws on a ${name}; anchorsForBbox turns it into an empty pool`, async () => {
				stubFetch(handler);
				await expect(makeService().loadAnchorsForBbox(GHENT, "cycling")).rejects.toThrow();

				stubFetch(handler);
				expect(await makeService().anchorsForBbox(GHENT, "cycling")).toEqual([]);
			});
		}

		it("does not cache a failed TileJSON: the next lookup tries again", async () => {
			let tileJsonCalls = 0;
			stubFetch((url) => {
				if (url !== TILEJSON_URL) return new Response(null, { status: 404 });
				tileJsonCalls++;
				return tileJsonCalls === 1 ? new Response(null, { status: 500 }) : tileJson();
			});
			const service = makeService();

			expect(await service.anchorsForBbox(GHENT, "cycling")).toEqual([]);
			expect(await service.anchorsForBbox(GHENT, "cycling")).toEqual([]);
			expect(tileJsonCalls).toBe(2);
		});

		it("passes an abort signal to every fetch", async () => {
			const signals: unknown[] = [];
			globalThis.fetch = (async (_url: string, init?: RequestInit) => {
				signals.push(init?.signal);
				return tileJson(null);
			}) as unknown as typeof fetch;

			await makeService().loadAnchorsForBbox(GHENT, "cycling");

			expect(signals).toHaveLength(1);
			expect(signals[0]).toBeInstanceOf(AbortSignal);
		});
	});
});
