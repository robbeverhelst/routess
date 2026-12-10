import { describe, expect, it } from "bun:test";

import type { EntityManager, EntityRepository } from "@mikro-orm/core";
import { NotFoundException } from "@nestjs/common";
import { BRUSSELS_ICR_SOURCE, buildExternalRouteSlugId, SEED_ADAPTERS, type SeedRoute } from "@routess/core";

import type { ExternalRoute } from "../entities/external-route.entity";
import type { SeedSource } from "../entities/seed-source.entity";
import { ExternalRoutesService } from "./external-routes.service";

// ExternalRoutesService on an in-memory store: SeedSource and ExternalRoute
// rows, a soft-delete filter that `filters: { softDelete: false }` lifts, and
// an EntityManager that inserts what it persists. Feeds come from an injected
// fetchText, so nothing touches the network. The Postgres path runs in the
// external-routes integration suite.

const DAY = 86_400_000;

type Row = Record<string, unknown>;

function makeSource(fields: Partial<SeedSource> = {}): SeedSource {
	return {
		id: 0,
		key: "manual-src",
		displayName: "Manual source",
		license: "CC0-1.0",
		attribution: "Someone",
		sourceUrl: "https://src.test",
		countries: ["BE"],
		activities: ["cycle"],
		status: "green",
		refreshIntervalDays: 30,
		...fields,
	} as SeedSource;
}

function makeService(seed: { sources?: SeedSource[]; routes?: ExternalRoute[] } = {}) {
	const sources: SeedSource[] = seed.sources ?? [];
	const routes: ExternalRoute[] = seed.routes ?? [];
	let nextId = 100;
	for (const s of sources) if (!s.id) s.id = nextId++;
	const calls = { flushes: 0, findAndCount: [] as Array<{ where: Row; options: Row }> };

	const sourceOf = (route: ExternalRoute) => (route.source as unknown as SeedSource).id;
	const visible = (route: ExternalRoute, options?: { filters?: { softDelete?: boolean } }) =>
		options?.filters?.softDelete === false || route.deletedAt == null;

	const seedSourceRepository = {
		findOne: async (where: { key: string }) => sources.find((s) => s.key === where.key) ?? null,
		findOneOrFail: async (where: { key: string }) => {
			const found = sources.find((s) => s.key === where.key);
			if (!found) throw new Error("SeedSource not found");
			return found;
		},
		find: async (_where: Row, options?: { orderBy?: { key: string } }) =>
			options?.orderBy ? [...sources].sort((a, b) => a.key.localeCompare(b.key)) : [...sources],
		create: (data: Row) => makeSource({ id: 0, ...data } as Partial<SeedSource>),
	} as unknown as EntityRepository<SeedSource>;

	const externalRouteRepository = {
		find: async (where: { source: number }, options?: { filters?: { softDelete?: boolean } }) =>
			routes.filter((r) => sourceOf(r) === where.source && visible(r, options)),
		count: async (where: { source: number }, options?: { filters?: { softDelete?: boolean } }) =>
			routes.filter((r) => sourceOf(r) === where.source && visible(r, options)).length,
		findOne: async (where: { id: number }) => routes.find((r) => r.id === where.id && visible(r)) ?? null,
		findAndCount: async (where: Row, options: Row) => {
			calls.findAndCount.push({ where, options });
			const live = routes.filter((r) => visible(r));
			return [live, live.length];
		},
		create: (data: Row) => ({
			...data,
			source: sources.find((s) => s.id === data.source),
			createdAt: new Date(),
			updatedAt: new Date(),
		}),
	} as unknown as EntityRepository<ExternalRoute>;

	const persistOne = (entity: Row) => {
		if ("sourceRecordId" in entity) {
			if (!routes.includes(entity as never)) {
				entity.id = nextId++;
				routes.push(entity as never);
			}
		} else if (!sources.includes(entity as never)) {
			entity.id = nextId++;
			sources.push(entity as never);
		}
	};
	const em = {
		persist: (entity: Row) => {
			persistOne(entity);
			return { flush: async () => void calls.flushes++ };
		},
		flush: async () => void calls.flushes++,
	} as unknown as EntityManager;

	return {
		service: new ExternalRoutesService(externalRouteRepository, seedSourceRepository, em),
		sources,
		routes,
		calls,
	};
}

function seedRoute(id: string, fields: Partial<SeedRoute> = {}): SeedRoute {
	return {
		sourceRecordId: id,
		name: `Route ${id}`,
		description: "A seeded route along quiet roads.",
		activity: "cycle",
		tags: ["seed"],
		distance: 5000,
		geometry: [
			[4.35, 50.85],
			[4.36, 50.86],
		],
		...fields,
	};
}

// A Brussels ICR GeoJSON feed with one route: icr-3, "(Radiale)".
const ICR_FEED = JSON.stringify({
	features: [
		{
			geometry: {
				type: "LineString",
				coordinates: [
					[4.35, 50.85],
					[4.36, 50.86],
				],
			},
			properties: { icr: "3", type: "Radial / Radiale" },
		},
	],
});

describe("ExternalRoutesService.ensureSource", () => {
	it("refuses to register a red source", async () => {
		const { service, sources } = makeService();
		await expect(service.ensureSource({ ...BRUSSELS_ICR_SOURCE, status: "red" })).rejects.toThrow(
			"Refusing to register blocklisted SeedSource 'brussels-icr'",
		);
		expect(sources).toEqual([]);
	});

	it("creates the row from adapter metadata", async () => {
		const { service, sources } = makeService();

		const source = await service.ensureSource(BRUSSELS_ICR_SOURCE);

		expect(sources).toEqual([source]);
		expect(source).toMatchObject({
			key: "brussels-icr",
			displayName: BRUSSELS_ICR_SOURCE.displayName,
			license: "CC0-1.0",
			attribution: BRUSSELS_ICR_SOURCE.attribution,
			sourceUrl: BRUSSELS_ICR_SOURCE.sourceUrl,
			countries: ["BE"],
			activities: ["cycle"],
			status: "green",
			refreshIntervalDays: 30,
			feedUrl: BRUSSELS_ICR_SOURCE.feedUrl,
		});
	});

	it("updates an existing row in place; meta's feedUrl wins, else the operator's survives", async () => {
		const existing = makeSource({ key: "brussels-icr", displayName: "Old", feedUrl: "https://operator.test/feed" });
		const { service, sources } = makeService({ sources: [existing] });

		await service.ensureSource({ ...BRUSSELS_ICR_SOURCE, feedUrl: undefined, displayName: "New" });
		expect(sources).toEqual([existing]);
		expect(existing.displayName).toBe("New");
		expect(existing.feedUrl).toBe("https://operator.test/feed");

		await service.ensureSource(BRUSSELS_ICR_SOURCE);
		expect(existing.feedUrl).toBe(BRUSSELS_ICR_SOURCE.feedUrl);
	});
});

describe("ExternalRoutesService.upsertSeedRoutes", () => {
	it("refuses a red source", async () => {
		const { service } = makeService({ sources: [makeSource({ status: "red" })] });
		await expect(service.upsertSeedRoutes("manual-src", [])).rejects.toThrow(
			"Refusing to ingest blocklisted SeedSource 'manual-src'",
		);
	});

	it("inserts new records with bbox, tags default and the source, and stamps lastRefreshedAt", async () => {
		const source = makeSource();
		const { service, routes } = makeService({ sources: [source] });

		const result = await service.upsertSeedRoutes("manual-src", [
			seedRoute("a", { sourceUpdatedAt: "2026-10-01T00:00:00Z" }),
			seedRoute("b", { tags: undefined }),
		]);

		expect(result).toEqual({ inserted: 2, updated: 0, unchanged: 0, removed: 0 });
		expect(routes.map((r) => r.sourceRecordId)).toEqual(["a", "b"]);
		expect(routes[0]).toMatchObject({
			name: "Route a",
			bboxMinLng: 4.35,
			bboxMinLat: 50.85,
			bboxMaxLng: 4.36,
			bboxMaxLat: 50.86,
			sourceUpdatedAt: new Date("2026-10-01T00:00:00Z"),
		});
		expect(routes[0].source).toBe(source as never);
		expect(routes[0].contentHash).toMatch(/^[0-9a-f]{64}$/);
		expect(routes[1].tags).toEqual([]);
		expect(source.lastRefreshedAt).toBeInstanceOf(Date);
	});

	it("is idempotent: the same seeds again are all unchanged", async () => {
		const { service } = makeService({ sources: [makeSource()] });
		await service.upsertSeedRoutes("manual-src", [seedRoute("a"), seedRoute("b")]);

		expect(await service.upsertSeedRoutes("manual-src", [seedRoute("a"), seedRoute("b")])).toEqual({
			inserted: 0,
			updated: 0,
			unchanged: 2,
			removed: 0,
		});
	});

	it("updates a changed record in place, keeping its id and an old sourceUpdatedAt when the seed has none", async () => {
		const { service, routes } = makeService({ sources: [makeSource()] });
		await service.upsertSeedRoutes("manual-src", [seedRoute("a", { sourceUpdatedAt: "2026-10-01T00:00:00Z" })]);
		const [row] = routes;
		const { id, contentHash } = row;

		const result = await service.upsertSeedRoutes("manual-src", [seedRoute("a", { name: "Renamed", tags: undefined })]);

		expect(result).toEqual({ inserted: 0, updated: 1, unchanged: 0, removed: 0 });
		expect(routes).toHaveLength(1);
		expect(row.id).toBe(id);
		expect(row.name).toBe("Renamed");
		expect(row.tags).toEqual([]);
		expect(row.contentHash).not.toBe(contentHash);
		expect(row.sourceUpdatedAt).toEqual(new Date("2026-10-01T00:00:00Z"));
	});

	it("ignores fields outside the content hash when deciding a record is unchanged", async () => {
		const { service } = makeService({ sources: [makeSource()] });
		await service.upsertSeedRoutes("manual-src", [seedRoute("a")]);

		const result = await service.upsertSeedRoutes("manual-src", [
			seedRoute("a", { sourceUpdatedAt: "2027-01-01T00:00:00Z" }),
		]);

		expect(result.unchanged).toBe(1);
	});

	it("soft-deletes records missing from the feed, once, and revives them when they return", async () => {
		const { service, routes } = makeService({ sources: [makeSource()] });
		await service.upsertSeedRoutes("manual-src", [seedRoute("a"), seedRoute("b")]);

		expect(await service.upsertSeedRoutes("manual-src", [seedRoute("a")])).toEqual({
			inserted: 0,
			updated: 0,
			unchanged: 1,
			removed: 1,
		});
		const b = routes.find((r) => r.sourceRecordId === "b");
		expect(b?.deletedAt).toBeInstanceOf(Date);

		expect((await service.upsertSeedRoutes("manual-src", [seedRoute("a")])).removed).toBe(0);

		expect(await service.upsertSeedRoutes("manual-src", [seedRoute("a"), seedRoute("b")])).toEqual({
			inserted: 0,
			updated: 1,
			unchanged: 1,
			removed: 0,
		});
		expect(b?.deletedAt).toBeUndefined();
		expect(routes).toHaveLength(2);
	});

	it("keeps the first of an in-batch duplicate and clamps long names and descriptions", async () => {
		const { service, routes } = makeService({ sources: [makeSource()] });

		const result = await service.upsertSeedRoutes("manual-src", [
			seedRoute("a", { name: "N".repeat(300), description: "D".repeat(2500) }),
			seedRoute("a", { name: "Second" }),
		]);

		expect(result.inserted).toBe(1);
		expect(routes).toHaveLength(1);
		expect(routes[0].name).toHaveLength(255);
		expect(routes[0].description).toHaveLength(2000);
	});

	it("leaves other sources' records alone", async () => {
		const other = makeSource({ key: "other" });
		const { service, routes } = makeService({ sources: [makeSource(), other] });
		await service.upsertSeedRoutes("other", [seedRoute("x")]);

		await service.upsertSeedRoutes("manual-src", []);

		expect(routes[0].deletedAt).toBeUndefined();
	});
});

describe("ExternalRoutesService.refreshSource", () => {
	it("404s an unknown key", async () => {
		const { service } = makeService();
		await expect(service.refreshSource("nope", async () => "")).rejects.toBeInstanceOf(NotFoundException);
	});

	it("registers a green adapter's row, then fetches, parses and upserts its feed", async () => {
		const { service, sources, routes } = makeService();
		const fetched: string[] = [];

		const run = await service.refreshSource("brussels-icr", async (url) => {
			fetched.push(url);
			return ICR_FEED;
		});

		expect(fetched).toEqual([BRUSSELS_ICR_SOURCE.feedUrl as string]);
		expect(run).toEqual({
			source: "brussels-icr",
			result: { inserted: 1, updated: 0, unchanged: 0, removed: 0 },
		});
		expect(routes[0]).toMatchObject({ sourceRecordId: "icr-3", name: "Gewestelijke fietsroute ICR 3 (Radiale)" });
		expect(sources[0].lastRefreshStats).toEqual(run.result as never);
		expect(sources[0].lastRefreshError).toBeUndefined();
	});

	it("forces a refresh even when the source is not due", async () => {
		const source = makeSource({ ...BRUSSELS_ICR_SOURCE, lastRefreshedAt: new Date() } as Partial<SeedSource>);
		const { service } = makeService({ sources: [source] });

		const run = await service.refreshSource("brussels-icr", async () => ICR_FEED);

		expect(run.result?.inserted).toBe(1);
	});

	it("records a failed fetch on the row and clears it on the next success", async () => {
		const { service, sources } = makeService();

		const failed = await service.refreshSource("brussels-icr", async () => {
			throw new Error("HTTP 503 fetching feed");
		});
		expect(failed).toEqual({ source: "brussels-icr", error: "HTTP 503 fetching feed" });
		expect(sources[0].lastRefreshError).toBe("HTTP 503 fetching feed");
		expect(sources[0].lastRefreshedAt).toBeUndefined();

		await service.refreshSource("brussels-icr", async () => ICR_FEED);
		expect(sources[0].lastRefreshError).toBeUndefined();
	});

	it("records a non-Error throw as its string", async () => {
		const { service, sources } = makeService();

		const run = await service.refreshSource("brussels-icr", () => Promise.reject("socket hang up"));

		expect(run.error).toBe("socket hang up");
		expect(sources[0].lastRefreshError).toBe("socket hang up");
	});

	it("skips a non-green source as blocked and a source without feeds as manual", async () => {
		const { service } = makeService({
			sources: [makeSource({ key: "yellow-src", status: "yellow", feedUrl: "https://x.test" }), makeSource()],
		});
		const fetchText = async () => {
			throw new Error("must not fetch");
		};

		expect(await service.refreshSource("yellow-src", fetchText)).toEqual({ source: "yellow-src", skipped: "blocked" });
		expect(await service.refreshSource("manual-src", fetchText)).toEqual({ source: "manual-src", skipped: "manual" });
	});

	it("reports a feed without a registered adapter as an error, without fetching", async () => {
		const { service } = makeService({ sources: [makeSource({ key: "orphan", feedUrl: "https://orphan.test" })] });

		const run = await service.refreshSource("orphan", async () => {
			throw new Error("must not fetch");
		});

		expect(run).toEqual({ source: "orphan", error: "no adapter registered" });
	});

	it("upserts nothing when one feed of a multi-feed source fails, so no route is swept", async () => {
		const eurovelo = SEED_ADAPTERS.find((a) => a.meta.key === "eurovelo");
		expect(eurovelo?.meta.feedUrls?.length).toBeGreaterThan(1);
		const { service, sources, routes } = makeService();
		await service.ensureSource(eurovelo?.meta as never);
		await service.upsertSeedRoutes("eurovelo", [seedRoute("ev-kept")]);
		const lastRefreshedAt = sources[0].lastRefreshedAt;
		let calls = 0;

		const run = await service.refreshSource("eurovelo", async () => {
			calls++;
			if (calls === 2) throw new Error("HTTP 404 fetching feed 2");
			return "<gpx></gpx>";
		});

		expect(run).toEqual({ source: "eurovelo", error: "HTTP 404 fetching feed 2" });
		expect(calls).toBe(2);
		expect(routes[0].deletedAt).toBeUndefined();
		expect(sources[0].lastRefreshedAt).toBe(lastRefreshedAt as Date);
	});
});

describe("ExternalRoutesService.refreshDueSources", () => {
	it("registers every green adapter, refreshes due ones and keeps going past a broken one", async () => {
		const notDue = makeSource({ key: "tv-icoonroutes", feedUrl: "https://tv.test", lastRefreshedAt: new Date() });
		const manual = makeSource();
		const { service, sources } = makeService({ sources: [notDue, manual] });
		const fetched: string[] = [];

		const results = await service.refreshDueSources(async (url) => {
			fetched.push(url);
			if (url === BRUSSELS_ICR_SOURCE.feedUrl) return ICR_FEED;
			throw new Error(`offline: ${url.slice(0, 20)}`);
		});

		const greenKeys = SEED_ADAPTERS.filter((a) => a.meta.status === "green").map((a) => a.meta.key);
		for (const key of greenKeys) expect(sources.map((s) => s.key)).toContain(key);
		const byKey = new Map(results.map((r) => [r.source, r]));
		expect(results).toHaveLength(sources.length);
		expect(byKey.get("tv-icoonroutes")).toEqual({ source: "tv-icoonroutes", skipped: "not-due" });
		expect(byKey.get("manual-src")).toEqual({ source: "manual-src", skipped: "manual" });
		expect(byKey.get("brussels-icr")?.result?.inserted).toBe(1);
		expect(byKey.get("ravel")?.error).toStartWith("offline:");
		expect(fetched).not.toContain("https://tv.test");
	});

	it("treats a source as due once its interval has passed", async () => {
		const source = makeSource({
			...BRUSSELS_ICR_SOURCE,
			lastRefreshedAt: new Date(Date.now() - 31 * DAY),
		} as Partial<SeedSource>);
		const almost = makeSource({
			key: "tv-icoonroutes",
			feedUrl: "https://tv.test",
			refreshIntervalDays: 7,
			lastRefreshedAt: new Date(Date.now() - 6 * DAY),
		});
		const { service } = makeService({ sources: [source, almost] });

		const results = await service.refreshDueSources(async (url) => {
			if (url === BRUSSELS_ICR_SOURCE.feedUrl) return ICR_FEED;
			throw new Error("offline");
		});

		expect(results.find((r) => r.source === "brussels-icr")?.result?.inserted).toBe(1);
		expect(results.find((r) => r.source === "tv-icoonroutes")).toEqual({
			source: "tv-icoonroutes",
			skipped: "not-due",
		});
	});
});

describe("ExternalRoutesService.sourceStats", () => {
	it("reports live and removed counts and the next automatic refresh per source, sorted by key", async () => {
		const lastRefreshedAt = new Date("2026-11-01T00:00:00Z");
		const auto = makeSource({
			key: "b-auto",
			feedUrl: "https://feed.test",
			lastRefreshedAt,
			refreshIntervalDays: 7,
			lastRefreshStats: { inserted: 1, updated: 0, unchanged: 0, removed: 1 },
		});
		const manual = makeSource({ key: "a-manual", lastRefreshError: "HTTP 500" });
		const blocked = makeSource({ key: "c-blocked", status: "yellow", feedUrl: "https://feed.test", lastRefreshedAt });
		const multiFeed = makeSource({ key: "eurovelo" });
		const { service } = makeService({ sources: [auto, manual, blocked, multiFeed] });
		await service.upsertSeedRoutes("b-auto", [seedRoute("1"), seedRoute("2"), seedRoute("3")]);
		await service.upsertSeedRoutes("b-auto", [seedRoute("1"), seedRoute("2")]);
		auto.lastRefreshedAt = lastRefreshedAt;

		const stats = await service.sourceStats();

		expect(stats.map((s) => s.key)).toEqual(["a-manual", "b-auto", "c-blocked", "eurovelo"]);
		expect(stats[1]).toEqual({
			key: "b-auto",
			displayName: "Manual source",
			license: "CC0-1.0",
			status: "green",
			routeCount: 2,
			removedCount: 1,
			refreshIntervalDays: 7,
			lastRefreshedAt: "2026-11-01T00:00:00.000Z",
			nextRefreshAt: "2026-11-08T00:00:00.000Z",
			automatic: true,
			lastRefreshError: null,
			// A direct upsert does not write lastRefreshStats; only a refresh run does.
			lastRefreshStats: { inserted: 1, updated: 0, unchanged: 0, removed: 1 },
		});
		expect(stats[0]).toMatchObject({
			automatic: false,
			nextRefreshAt: null,
			lastRefreshedAt: null,
			lastRefreshError: "HTTP 500",
			lastRefreshStats: null,
			routeCount: 0,
			removedCount: 0,
		});
		expect(stats[2]).toMatchObject({ automatic: false, nextRefreshAt: null });
		// Adapter-provided feed URLs make a source automatic without a feedUrl; never synced → no next time.
		expect(stats[3]).toMatchObject({ automatic: true, nextRefreshAt: null });
	});
});

function externalRow(id: number, source: SeedSource, fields: Partial<ExternalRoute> = {}): ExternalRoute {
	return {
		id,
		name: `Seeded route ${id}`,
		description: "A seeded route along quiet roads.",
		distance: 5000,
		activity: "cycle",
		tags: ["seed"],
		geometry: Array.from({ length: 200 }, (_, i) => [4 + i * 0.001, 50 + i * 0.001]),
		source,
		sourceRecordId: String(id),
		contentHash: "x",
		updatedAt: new Date("2026-11-05T00:00:00Z"),
		createdAt: new Date("2026-11-01T00:00:00Z"),
		...fields,
	} as unknown as ExternalRoute;
}

describe("ExternalRoutesService reads", () => {
	const source = makeSource({ key: "osm-belgium", displayName: "OSM", license: "ODbL-1.0", attribution: "© OSM" });
	const sourceDto = {
		key: "osm-belgium",
		name: "OSM",
		license: "ODbL-1.0",
		attribution: "© OSM",
		url: "https://src.test",
	};

	it("indexable matches: summary fields only, gate re-checked in memory, no geometry", async () => {
		const { service, calls } = makeService({
			sources: [source],
			routes: [externalRow(1, source), externalRow(2, source, { name: "Untitled", tags: [], description: "" })],
		});

		const result = await service.findPublicMatches({ activity: "cycle" }, "indexable", 25);

		const [call] = calls.findAndCount;
		expect(call.where.activity).toBe("cycle");
		expect(call.options).toMatchObject({ populate: ["source"], orderBy: { updatedAt: "DESC", id: "DESC" }, limit: 25 });
		expect(call.options.fields).not.toContain("geometry");
		expect(call.options.fields).toContain("source.license");
		expect(result.total).toBe(2);
		expect(result.items).toEqual([
			{
				id: 1,
				name: "Seeded route 1",
				distance: 5000,
				updatedAt: "2026-11-05T00:00:00.000Z",
				slugId: buildExternalRouteSlugId("Seeded route 1", 1),
				activity: "cycle",
				elevationGain: undefined,
				tags: ["seed"],
				placeCity: undefined,
				placeRegion: undefined,
				placeCountryCode: undefined,
				geometry: undefined,
				source: sourceDto,
			},
		]);
	});

	it("public matches: every row, with downsampled geometry", async () => {
		const { service, calls } = makeService({
			sources: [source],
			routes: [externalRow(1, source), externalRow(2, source, { name: "Untitled", tags: [] })],
		});

		const result = await service.findPublicMatches({}, "public", 10);

		expect(calls.findAndCount[0].options.fields).toContain("geometry");
		expect(result.items.map((i) => i.id)).toEqual([1, 2]);
		expect(result.items[0].geometry?.length).toBeLessThanOrEqual(80);
	});

	it("findById maps the response and findEntityForGpx returns the row; both 404 when absent", async () => {
		const row = externalRow(1, source);
		const { service } = makeService({
			sources: [source],
			routes: [row, externalRow(2, source, { deletedAt: new Date() })],
		});

		const dto = await service.findById(1);
		expect(dto).toMatchObject({
			id: 1,
			kind: "external",
			source: sourceDto,
			slugId: buildExternalRouteSlugId(row.name, 1),
		});
		expect(await service.findEntityForGpx(1)).toBe(row);

		await expect(service.findById(2)).rejects.toThrow("External route 2 not found");
		await expect(service.findById(9)).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.findEntityForGpx(9)).rejects.toBeInstanceOf(NotFoundException);
	});
});
