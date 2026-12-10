import { describe, expect, it } from "bun:test";

import type { EntityManager } from "@mikro-orm/core";
import { INDEXABLE_MIN_DISTANCE_METERS } from "@routess/core";
import { Route } from "src/entities/route.entity";
import { ownerRouteCountSql, RouteLibraryService } from "src/route-library/route-library.service";

// The Route read model through its interface, on a fake EntityManager that
// records what reached the database. The SQL is pinned word for word (modulo
// whitespace): these reads moved here from profiles, users and admin, and the
// move must not change a single result. The real database path runs in the
// integration suite (`/users/me`, `/profiles/:handle`, the admin user list).

const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();

interface Call {
	sql: string;
	params: unknown[];
}

function makeLibrary(rows: unknown[] = []) {
	const calls: Call[] = [];
	const counts: Array<{ em: string; entity: unknown; where: unknown }> = [];
	const finds: Array<{ entity: unknown; where: unknown; options: unknown }> = [];
	const fakeEm = (name: string) =>
		({
			getConnection: () => ({
				execute: async (sql: string, params: unknown[]) => {
					calls.push({ sql: squash(sql), params });
					return rows;
				},
			}),
			find: async (entity: unknown, where: unknown, options: unknown) => {
				finds.push({ entity, where, options });
				return rows;
			},
			count: async (entity: unknown, where: unknown) => {
				counts.push({ em: name, entity, where });
				return 4;
			},
		}) as unknown as EntityManager;
	const library = new RouteLibraryService(fakeEm("default"));
	return { library, calls, counts, finds, fakeEm };
}

describe("RouteLibraryService.ownerStats", () => {
	it("library scope: every saved Route of the owner, any visibility, summed through text", async () => {
		const { library, calls } = makeLibrary([{ count: 3, distance: 12_345.6, elevation: 0 }]);

		const stats = await library.ownerStats(7, "library");

		expect(stats).toEqual({ count: 3, distance: 12_345.6, elevationGain: 0 });
		expect(calls).toEqual([
			{
				sql: squash(`select count(*)::int as count, coalesce(sum("distance"::text::float8), 0) as distance, 0 as elevation
					from "route"
					where "user_id" = ? and "deleted_at" is null`),
				params: [7],
			},
		]);
	});

	it("public scope: only the owner's public Routes, distance summed like the library, plus elevation", async () => {
		const { library, calls } = makeLibrary([{ count: 2, distance: 40_000.4, elevation: 812.5 }]);

		const stats = await library.ownerStats(9, "public");

		expect(stats).toEqual({ count: 2, distance: 40_000.4, elevationGain: 812.5 });
		expect(calls).toEqual([
			{
				sql: squash(`select count(*)::int as count,
					coalesce(sum("distance"::text::float8), 0) as distance,
					coalesce(sum("elevation_gain"), 0)::float as elevation
					from "route"
					where "user_id" = ? and "visibility" = 'public' and "deleted_at" is null`),
				params: [9],
			},
		]);
	});

	it("both scopes sum distance the same way, so /users/me and the Profile cannot disagree on method", async () => {
		const { library, calls } = makeLibrary([]);

		await library.ownerStats(1, "library");
		await library.ownerStats(1, "public");

		const distanceSum = (sql: string) => sql.match(/select count\(\*\)::int as count, (.*?) as distance/)?.[1];
		expect(distanceSum(calls[0].sql)).toBe(`coalesce(sum("distance"::text::float8), 0)`);
		expect(distanceSum(calls[1].sql)).toBe(distanceSum(calls[0].sql));
	});

	it("an owner without Routes gets zeros, not undefined", async () => {
		const { library } = makeLibrary([]);

		expect(await library.ownerStats(1, "library")).toEqual({ count: 0, distance: 0, elevationGain: 0 });
		expect(await library.ownerStats(1, "public")).toEqual({ count: 0, distance: 0, elevationGain: 0 });
	});
});

describe("RouteLibraryService.publicByOwner", () => {
	it("profile view: the owner's public Routes, newest PublishedAt first with an id tiebreaker, 50 of them", async () => {
		const { library, finds } = makeLibrary([{ id: 1 }]);

		expect(await library.publicByOwner(7, "profile")).toEqual([{ id: 1 }] as never);
		expect(finds).toEqual([
			{
				entity: Route,
				where: { user: 7, visibility: "public" },
				options: { orderBy: { publishedAt: "desc nulls last", id: "DESC" }, limit: 50 },
			},
		]);
	});

	it("browse view: the owner's public Routes with the owner loaded, in the same PublishedAt order, 100 of them", async () => {
		const { library, finds } = makeLibrary();

		await library.publicByOwner(7, "browse");

		expect(finds).toEqual([
			{
				entity: Route,
				where: { user: 7, visibility: "public" },
				options: { populate: ["user"], orderBy: { publishedAt: "desc nulls last", id: "DESC" }, limit: 100 },
			},
		]);
	});
});

// Rows as the database hands them back after the SQL prefilter; the
// canonical gate (isRouteIndexable) still has the final word in memory.
const indexable = (overrides: Record<string, unknown> = {}) => ({
	name: "Scheldt loop",
	distance: 25_000,
	description: "Along the river and back through the fields.",
	tags: [],
	visibility: "public",
	...overrides,
});
const belowTheBar = (overrides: Record<string, unknown> = {}) => indexable({ name: "Untitled route", ...overrides });

describe("RouteLibraryService Indexable reads", () => {
	it("indexableCountFor counts the owner's public Routes that pass the canonical gate, over all of them", async () => {
		const { library, finds } = makeLibrary([
			indexable(),
			belowTheBar(),
			indexable({ description: "", tags: ["gravel"] }),
		]);

		expect(await library.indexableCountFor(7)).toBe(2);
		expect(finds).toEqual([
			{
				entity: Route,
				where: { user: 7, visibility: "public", distance: { $gte: INDEXABLE_MIN_DISTANCE_METERS } },
				options: { fields: ["id", "name", "distance", "description", "tags", "visibility"] },
			},
		]);
	});

	it("indexableOwners groups Indexable Routes per owner, dated by the newest one", async () => {
		const newest = new Date("2026-12-01T10:00:00Z");
		const older = new Date("2026-11-01T10:00:00Z");
		const { library, finds } = makeLibrary([
			indexable({ user: { id: 1 }, updatedAt: newest }),
			belowTheBar({ user: { id: 2 }, updatedAt: newest }),
			indexable({ user: { id: 1 }, updatedAt: older }),
			indexable({ user: { id: 2 }, updatedAt: older }),
		]);

		const owners = await library.indexableOwners();

		expect([...owners.entries()]).toEqual([
			[1, { count: 2, updatedAt: newest }],
			[2, { count: 1, updatedAt: older }],
		]);
		expect(finds).toEqual([
			{
				entity: Route,
				where: { visibility: "public", distance: { $gte: INDEXABLE_MIN_DISTANCE_METERS } },
				options: {
					fields: ["id", "name", "distance", "description", "tags", "visibility", "updatedAt", "user"],
					orderBy: { updatedAt: "DESC" },
					limit: 5000,
				},
			},
		]);
	});

	it("indexableWithPlace reads one activity's public Routes with a Place, gated, in the 5000-row window", async () => {
		const keep = indexable({ placeCity: "Ghent" });
		const { library, finds } = makeLibrary([keep, belowTheBar({ placeCity: "Ghent" })]);

		expect(await library.indexableWithPlace("cycle")).toEqual([keep] as never);
		expect(finds).toEqual([
			{
				entity: Route,
				where: {
					activity: "cycle",
					placeCity: { $ne: null },
					visibility: "public",
					distance: { $gte: INDEXABLE_MIN_DISTANCE_METERS },
				},
				options: {
					fields: [
						"name",
						"distance",
						"description",
						"tags",
						"placeCity",
						"placeRegion",
						"placeCountryCode",
						"updatedAt",
						"visibility",
					],
					limit: 5000,
				},
			},
		]);
	});
});

describe("RouteLibraryService.libraryOf", () => {
	it("reads the owner's whole library, any visibility, oldest first, up to the limit", async () => {
		const { library, finds } = makeLibrary([{ id: 3 }]);

		expect(await library.libraryOf(7, 1000)).toEqual([{ id: 3 }] as never);
		expect(finds).toEqual([
			{ entity: Route, where: { user: 7 }, options: { orderBy: { createdAt: "ASC" }, limit: 1000 } },
		]);
	});
});

describe("RouteLibraryService.count", () => {
	it("counts the owner's Routes through the ORM, so the soft-delete filter applies", async () => {
		const { library, counts } = makeLibrary();

		expect(await library.count(7)).toBe(4);
		expect(counts).toEqual([{ em: "default", entity: Route, where: { user: 7 } }]);
	});

	it("counts inside the caller's transaction when given its EntityManager", async () => {
		const { library, counts, fakeEm } = makeLibrary();

		await library.count(7, fakeEm("transaction"));

		expect(counts).toEqual([{ em: "transaction", entity: Route, where: { user: 7 } }]);
	});
});

describe("ownerRouteCountSql", () => {
	it("is the admin user list's correlated count: any visibility, soft-deleted excluded", () => {
		expect(ownerRouteCountSql("u")).toBe(
			`(select count(*)::int from "route" r where r."user_id" = u."id" and r."deleted_at" is null)`,
		);
	});
});
