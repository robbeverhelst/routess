import { describe, expect, it } from "bun:test";

import {
	type EntityManager,
	type EntityRepository,
	QueryOrder,
	UniqueConstraintViolationException,
} from "@mikro-orm/core";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";

import type { AppConfig } from "../config/app-config";
import { Route } from "../entities/route.entity";
import type { ExternalRoutesService } from "../external-routes/external-routes.service";
import type { PlacesService } from "../places/places.service";
import { RouteLibraryService } from "../route-library/route-library.service";
import { ROUTE_DELETED } from "../telemetry/domain-events";
import type { CreateRouteDto } from "./dto/create-route.dto";
import type { PublicRouteSummaryDto } from "./dto/public-route-summary.dto";
import { RouteAccess } from "./route-access";
import type { RouteOrigin, RouteWriter } from "./route-writer";
import { RoutesService } from "./routes.service";
import type { SurfaceCompositionService } from "./surface-composition.service";

// RoutesService on in-memory doubles: the repository answers from a list of
// Routes, RouteWriter and ExternalRoutesService record what they are asked.
// The SQL behind the listing filters runs in the routes and
// public-routes-listing integration suites.

const SALT = "salt";

function owner(id: number) {
	const serialized = { id, name: `User ${id}`, handle: `user${id}`, avatar: null };
	return { ...serialized, toJSON: () => serialized };
}

let nextId = 1;
function makeRoute(fields: Partial<Route> & { ownerId?: number } = {}): Route {
	const { ownerId = 7, ...rest } = fields;
	return Object.assign(new Route(), {
		id: nextId++,
		name: "Scheldt loop",
		description: "A long enough description for the gate.",
		activity: "cycle",
		visibility: "private",
		tags: [],
		favourite: false,
		waypoints: [
			{ coord: [3.7, 51.05], type: "routed" },
			{ coord: [3.8, 51.1], type: "routed" },
		],
		geometry: [
			[3.7, 51.05],
			[3.8, 51.1],
		],
		distance: 12_000,
		placeCity: "Ghent",
		createdAt: new Date("2026-11-01T00:00:00Z"),
		updatedAt: new Date("2026-11-02T00:00:00Z"),
		user: owner(ownerId),
		...rest,
	} as Partial<Route>);
}

interface Options {
	routes?: Route[];
	external?: { items: PublicRouteSummaryDto[]; total: number };
	writer?: (ownerId: number, origin: RouteOrigin) => Promise<Route>;
}

function makeService(options: Options = {}) {
	const routes = options.routes ?? [];
	const calls = {
		findOne: [] as Array<{ where: Record<string, unknown>; options: unknown }>,
		findAndCount: [] as Array<{ where: Record<string, unknown>; options: Record<string, unknown> }>,
		find: [] as Array<{ where: Record<string, unknown>; options: unknown }>,
		writer: [] as Array<{ ownerId: number; origin: RouteOrigin }>,
		external: [] as Array<{ filters: unknown; gate: string; take: number }>,
		flushed: [] as Route[],
		removed: [] as Route[],
		places: [] as number[],
		surfaces: [] as number[],
		events: [] as unknown[],
		cleared: 0,
	};
	const matches = (route: Route, where: Record<string, unknown>) =>
		Object.entries(where).every(([key, value]) => {
			if (key === "user") return route.user.id === value;
			return (route as unknown as Record<string, unknown>)[key] === value;
		});

	const repository = {
		findOne: async (where: Record<string, unknown>, findOptions?: unknown) => {
			calls.findOne.push({ where, options: findOptions });
			return routes.find((r) => matches(r, where)) ?? null;
		},
		findAndCount: async (where: Record<string, unknown>, findOptions: Record<string, unknown>) => {
			calls.findAndCount.push({ where, options: findOptions });
			const found = routes.filter((r) => r.visibility === (where.visibility ?? r.visibility));
			return [found.slice(0, findOptions.limit as number), found.length];
		},
		find: async (where: Record<string, unknown>, findOptions: unknown) => {
			calls.find.push({ where, options: findOptions });
			return routes.filter((r) => matches(r, where));
		},
		assign: (route: Route, data: object) => Object.assign(route, data),
	} as unknown as EntityRepository<Route>;

	const em = {
		findOne: async (_entity: unknown, where: Record<string, unknown>) => {
			calls.findOne.push({ where, options: "em" });
			return routes.find((r) => r.user.id === where.user && r.clientRef === where.clientRef) ?? null;
		},
		persist: (route: Route) => ({ flush: async () => void calls.flushed.push(route) }),
		remove: (route: Route) => ({ flush: async () => void calls.removed.push(route) }),
		// The Route read model (RouteLibraryService) reads through the EM.
		find: async (_entity: unknown, where: Record<string, unknown>, findOptions: unknown) => {
			calls.find.push({ where, options: findOptions });
			return routes.filter((r) => matches(r, where));
		},
		populate: async () => undefined,
		clear: () => void calls.cleared++,
	} as unknown as EntityManager;

	const events = new EventEmitter2();
	events.on(ROUTE_DELETED, (payload) => calls.events.push(payload));

	const writer = {
		create: async (ownerId: number, origin: RouteOrigin) => {
			calls.writer.push({ ownerId, origin });
			if (options.writer) return options.writer(ownerId, origin);
			const route = makeRoute({ ownerId, name: "input" in origin ? origin.input.name : "copy" });
			routes.push(route);
			return route;
		},
	} as unknown as RouteWriter;

	const externalRoutes = {
		findPublicMatches: async (filters: unknown, gate: string, take: number) => {
			calls.external.push({ filters, gate, take });
			return options.external ?? { items: [], total: 0 };
		},
	} as unknown as ExternalRoutesService;

	const places = { derivePlaceForRoute: async (id: number) => void calls.places.push(id) } as unknown as PlacesService;
	const surfaces = {
		deriveForRoute: async (id: number) => void calls.surfaces.push(id),
	} as unknown as SurfaceCompositionService;
	const config = { analytics: { salt: SALT } } as AppConfig;

	const service = new RoutesService(
		repository,
		em,
		events,
		config,
		places,
		surfaces,
		externalRoutes,
		writer,
		new RouteAccess(repository),
		new RouteLibraryService(em),
	);
	return { service, calls, routes };
}

const DTO: CreateRouteDto = {
	name: "New loop",
	activity: "cycle",
	waypoints: [
		{ coord: [3.7, 51.05], type: "routed" },
		{ coord: [3.8, 51.1], type: "routed" },
	],
};

describe("RoutesService.create", () => {
	it("creates a draft through RouteWriter, carrying the provenance", async () => {
		const { service, calls } = makeService();

		const dto = await service.create({ ...DTO, provenance: "gpx-import" }, 7);

		expect(calls.writer).toEqual([{ ownerId: 7, origin: { kind: "draft", input: DTO, provenance: "gpx-import" } }]);
		expect(dto.name).toBe("New loop");
		expect(dto.user.id).toBe(7);
	});

	it("creates a fork when forkedFromExternalRouteId is set, whatever the provenance", async () => {
		const { service, calls } = makeService();

		await service.create({ ...DTO, provenance: "valhalla", forkedFromExternalRouteId: 33 }, 7);

		expect(calls.writer[0].origin).toEqual({ kind: "fork", input: DTO, externalRouteId: 33 });
	});

	it("rejects external-fork provenance without a source", async () => {
		const { service, calls } = makeService();

		await expect(service.create({ ...DTO, provenance: "external-fork" }, 7)).rejects.toBeInstanceOf(
			BadRequestException,
		);
		expect(calls.writer).toEqual([]);
	});

	it("returns the existing Route for a replayed clientRef without creating another", async () => {
		const existing = makeRoute({ ownerId: 7, clientRef: "device-1", name: "First save" });
		const { service, calls } = makeService({ routes: [existing] });

		const dto = await service.create({ ...DTO, clientRef: "device-1" }, 7);

		expect(dto.id).toBe(existing.id);
		expect(dto.name).toBe("First save");
		expect(calls.writer).toEqual([]);
	});

	it("does not match another user's clientRef", async () => {
		const { service, calls } = makeService({ routes: [makeRoute({ ownerId: 8, clientRef: "device-1" })] });

		await service.create({ ...DTO, clientRef: "device-1" }, 7);

		expect(calls.writer).toHaveLength(1);
		expect(calls.writer[0].origin).toEqual({ kind: "draft", input: { ...DTO, clientRef: "device-1" } } as never);
	});

	it("returns the winner's Route when a concurrent replay loses the unique clientRef race", async () => {
		const winner = makeRoute({ ownerId: 7, clientRef: "device-1", name: "Winner" });
		const harness = makeService({
			writer: async () => {
				harness.routes.push(winner);
				throw new UniqueConstraintViolationException(new Error("duplicate key"));
			},
		});

		const dto = await harness.service.create({ ...DTO, clientRef: "device-1" }, 7);

		expect(dto.id).toBe(winner.id);
		expect(harness.calls.cleared).toBe(1);
	});

	it("rethrows a unique violation without a clientRef, and other errors as they are", async () => {
		const unique = new UniqueConstraintViolationException(new Error("duplicate key"));
		const a = makeService({ writer: async () => Promise.reject(unique) });
		await expect(a.service.create(DTO, 7)).rejects.toBe(unique);
		expect(a.calls.cleared).toBe(0);

		const other = new Error("db down");
		const b = makeService({ writer: async () => Promise.reject(other) });
		await expect(b.service.create({ ...DTO, clientRef: "device-1" }, 7)).rejects.toBe(other);
	});

	it("rethrows the unique violation when the winner cannot be found either", async () => {
		const unique = new UniqueConstraintViolationException(new Error("duplicate key"));
		const { service } = makeService({ writer: async () => Promise.reject(unique) });

		await expect(service.create({ ...DTO, clientRef: "device-1" }, 7)).rejects.toBe(unique);
	});
});

describe("RoutesService reads by id and share token", () => {
	const privateRoute = makeRoute({ ownerId: 7, visibility: "private", shareToken: "tok-private" });
	const unlisted = makeRoute({ ownerId: 7, visibility: "unlisted", shareToken: "tok-unlisted" });
	const publicRoute = makeRoute({ ownerId: 7, visibility: "public", shareToken: "tok-public" });
	const routes = [privateRoute, unlisted, publicRoute];

	it("findOne serves the owner every visibility and others only public; everything else 404s", async () => {
		const { service } = makeService({ routes });

		for (const route of routes) expect((await service.findOne(route.id, 7)).id).toBe(route.id);
		expect((await service.findOne(publicRoute.id, 8)).id).toBe(publicRoute.id);
		expect((await service.findOne(publicRoute.id, null)).id).toBe(publicRoute.id);
		for (const viewer of [8, null]) {
			await expect(service.findOne(privateRoute.id, viewer)).rejects.toBeInstanceOf(NotFoundException);
			await expect(service.findOne(unlisted.id, viewer)).rejects.toBeInstanceOf(NotFoundException);
		}
		await expect(service.findOne(9999, 7)).rejects.toBeInstanceOf(NotFoundException);
	});

	it("findForGpx applies the same visibility rules and returns the entity", async () => {
		const { service } = makeService({ routes });

		expect(await service.findForGpx(privateRoute.id, 7)).toBe(privateRoute);
		expect(await service.findForGpx(publicRoute.id, null)).toBe(publicRoute);
		await expect(service.findForGpx(unlisted.id, 8)).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.findForGpx(9999, 7)).rejects.toBeInstanceOf(NotFoundException);
	});

	it("share tokens serve public and unlisted routes to anyone, never private ones", async () => {
		const { service } = makeService({ routes });

		expect((await service.findOneByShareToken("tok-unlisted")).id).toBe(unlisted.id);
		expect((await service.findOneByShareToken("tok-public")).id).toBe(publicRoute.id);
		await expect(service.findOneByShareToken("tok-private")).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.findOneByShareToken("nope")).rejects.toBeInstanceOf(NotFoundException);

		expect(await service.findForGpxByShareToken("tok-unlisted")).toBe(unlisted);
		await expect(service.findForGpxByShareToken("tok-private")).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.findForGpxByShareToken("nope")).rejects.toBeInstanceOf(NotFoundException);
	});
});

describe("RoutesService owner listings", () => {
	it("findAll pages the user's routes newest first with the owner populated", async () => {
		const { service, calls } = makeService({ routes: [makeRoute({ ownerId: 7 })] });

		const page = await service.findAll(7, 20, 40);

		expect(calls.findAndCount[0]).toEqual({
			where: { user: 7 },
			options: { populate: ["user"], orderBy: { createdAt: "DESC" }, limit: 20, offset: 40 },
		});
		expect(page.total).toBe(1);
		expect(page.items).toHaveLength(1);
	});

	it("findPublicByOwner lists at most 100 public routes, newest PublishedAt first", async () => {
		const { service, calls } = makeService({
			routes: [makeRoute({ ownerId: 7, visibility: "public" }), makeRoute({ ownerId: 7, visibility: "unlisted" })],
		});

		const items = await service.findPublicByOwner(7);

		expect(calls.find[0]).toEqual({
			where: { user: 7, visibility: "public" },
			options: { populate: ["user"], orderBy: { publishedAt: "desc nulls last", id: "DESC" }, limit: 100 },
		});
		expect(items.map((r) => r.visibility)).toEqual(["public"]);
	});
});

describe("RoutesService.update", () => {
	it("404s a route the user does not own", async () => {
		const { service } = makeService({ routes: [makeRoute({ ownerId: 8 })] });
		await expect(service.update(nextId - 1, { name: "x" }, 7)).rejects.toBeInstanceOf(NotFoundException);
	});

	it("stamps publishedAt on the first switch to public and never bumps it", async () => {
		const route = makeRoute({ ownerId: 7 });
		const { service } = makeService({ routes: [route] });

		await service.update(route.id, { visibility: "public" }, 7);
		const first = route.publishedAt;
		expect(first).toBeInstanceOf(Date);

		await service.update(route.id, { visibility: "private" }, 7);
		await service.update(route.id, { visibility: "public" }, 7);
		expect(route.publishedAt).toBe(first as Date);
	});

	it("a metadata-only edit keeps bbox and surface, and derives nothing when Place and surface exist", async () => {
		const surfaceComposition = { total: 1 } as never;
		const route = makeRoute({ ownerId: 7, surfaceComposition, bboxMinLat: 1 });
		const { service, calls } = makeService({ routes: [route] });

		const dto = await service.update(route.id, { name: "Renamed" }, 7);

		expect(dto.name).toBe("Renamed");
		expect(route.surfaceComposition).toBe(surfaceComposition);
		expect(route.bboxMinLat).toBe(1);
		expect(calls.flushed).toEqual([route]);
		expect(calls.places).toEqual([]);
		expect(calls.surfaces).toEqual([]);
	});

	it("a geometry edit recomputes the bbox, clears the surface and re-derives both when the start moved", async () => {
		const route = makeRoute({ ownerId: 7, surfaceComposition: { total: 1 } as never });
		const { service, calls } = makeService({ routes: [route] });

		await service.update(
			route.id,
			{
				geometry: [
					[4.0, 50.0],
					[4.2, 50.4],
				],
			},
			7,
		);

		expect([route.bboxMinLng, route.bboxMinLat, route.bboxMaxLng, route.bboxMaxLat]).toEqual([4.0, 50.0, 4.2, 50.4]);
		expect(route.surfaceComposition).toBeNull();
		expect(calls.places).toEqual([route.id]);
		expect(calls.surfaces).toEqual([route.id]);
	});

	it("a waypoint edit with the same start re-derives the surface but not the Place", async () => {
		const route = makeRoute({ ownerId: 7, geometry: undefined, surfaceComposition: { total: 1 } as never });
		const { service, calls } = makeService({ routes: [route] });

		await service.update(
			route.id,
			{
				waypoints: [
					{ coord: [3.7, 51.05], type: "routed" },
					{ coord: [3.9, 51.2], type: "routed" },
				],
			},
			7,
		);

		expect([route.bboxMaxLng, route.bboxMaxLat]).toEqual([3.9, 51.2]);
		expect(calls.places).toEqual([]);
		expect(calls.surfaces).toEqual([route.id]);
	});

	it("retries a missing Place and a missing surface on any edit", async () => {
		const route = makeRoute({ ownerId: 7, placeCity: undefined, surfaceComposition: null });
		const { service, calls } = makeService({ routes: [route] });

		await service.update(route.id, { name: "Renamed" }, 7);

		expect(calls.places).toEqual([route.id]);
		expect(calls.surfaces).toEqual([route.id]);
	});
});

describe("RoutesService removal", () => {
	it("remove soft-deletes the owner's route and emits route.deleted", async () => {
		const route = makeRoute({ ownerId: 7 });
		const { service, calls } = makeService({ routes: [route] });

		await service.remove(route.id, 7);

		expect(route.deletedAt).toBeInstanceOf(Date);
		expect(calls.flushed).toEqual([route]);
		expect(calls.events).toEqual([{ userId: 7 }]);
	});

	it("remove 404s someone else's route without emitting", async () => {
		const route = makeRoute({ ownerId: 8 });
		const { service, calls } = makeService({ routes: [route] });

		await expect(service.remove(route.id, 7)).rejects.toBeInstanceOf(NotFoundException);
		expect(route.deletedAt).toBeUndefined();
		expect(calls.events).toEqual([]);
	});

	it("hardDelete removes the owner's route, looking past the soft-delete filter", async () => {
		const route = makeRoute({ ownerId: 7, deletedAt: new Date() });
		const { service, calls } = makeService({ routes: [route] });

		await service.hardDelete(route.id, 7);

		expect(calls.findOne[0]).toEqual({ where: { id: route.id, user: 7 }, options: { filters: { softDelete: false } } });
		expect(calls.removed).toEqual([route]);
		await expect(service.hardDelete(route.id, 8)).rejects.toBeInstanceOf(NotFoundException);
	});
});

function external(id: number, stamps: { updatedAt: string; publishedAt?: string }, geometry?: [number, number][]) {
	return { id, name: `External ${id}`, distance: 5000, slugId: `e-${id}`, user: null, ...stamps, geometry } as never;
}

describe("RoutesService.findPublicListing (indexable gate)", () => {
	it("defaults to the indexable gate, filters through isRouteIndexable and merges by updatedAt", async () => {
		const good = makeRoute({ visibility: "public", tags: ["gravel"], updatedAt: new Date("2026-11-10T00:00:00Z") });
		const untitled = makeRoute({ visibility: "public", name: "Untitled route", tags: ["x"] });
		const { service, calls } = makeService({
			routes: [good, untitled],
			external: {
				items: [
					external(900, { updatedAt: "2026-11-20T00:00:00.000Z" }),
					external(901, { updatedAt: "2026-11-01T00:00:00.000Z" }),
				],
				total: 2,
			},
		});

		const page = await service.findPublicListing({ activity: "cycle" } as never, 10, 0);

		const [call] = calls.findAndCount;
		expect(call.where.visibility).toBe("public");
		expect(call.where.activity).toBe("cycle");
		expect(call.options).toEqual({
			fields: expect.not.arrayContaining(["geometry", "waypoints"]),
			populate: ["user"],
			orderBy: { updatedAt: "DESC", id: "DESC" },
			limit: 10,
		});
		expect(calls.external).toEqual([
			{
				filters: {
					activity: "cycle",
					placeCity: undefined,
					minDistance: undefined,
					maxDistance: undefined,
					bbox: undefined,
				},
				gate: "indexable",
				take: 10,
			},
		]);
		expect(page.items.map((i) => i.id)).toEqual([900, good.id, 901]);
		expect(page.items[1].geometry).toBeUndefined();
		// The total counts SQL candidates, before the in-memory gate.
		expect(page.total).toBe(4);
	});

	it("fetches offset + limit from both sources and slices the merged page", async () => {
		const routes = [1, 2, 3].map((d) =>
			makeRoute({ visibility: "public", tags: ["t"], updatedAt: new Date(`2026-11-0${d}T00:00:00Z`) }),
		);
		const { service, calls } = makeService({ routes });

		const page = await service.findPublicListing({} as never, 2, 1);

		expect(calls.findAndCount[0].options.limit).toBe(3);
		expect(calls.external[0].take).toBe(3);
		expect(page.items.map((i) => i.id)).toEqual([routes[1].id, routes[0].id]);
	});

	it("rejects a malformed bbox", async () => {
		const { service } = makeService();
		await expect(service.findPublicListing({ bbox: "1,2,3" } as never, 10, 0)).rejects.toBeInstanceOf(
			BadRequestException,
		);
	});
});

describe("RoutesService.findPublicListing (public gate)", () => {
	it("orders by publishedAt (externals by updatedAt) over a doubled window, with geometry", async () => {
		const published = makeRoute({ visibility: "public", publishedAt: new Date("2026-11-15T00:00:00Z") });
		const { service, calls } = makeService({
			routes: [published],
			external: { items: [external(900, { updatedAt: "2026-11-20T00:00:00.000Z" })], total: 1 },
		});

		const page = await service.findPublicListing({ gate: "public" } as never, 5, 5);

		const [call] = calls.findAndCount;
		expect(call.options.limit).toBe(20);
		expect(call.options.fields).toContain("geometry");
		expect(call.options.orderBy).toEqual({ publishedAt: QueryOrder.DESC_NULLS_LAST, id: "DESC" });
		expect(calls.external[0]).toMatchObject({ gate: "public", take: 20 });
		expect(page.total).toBe(2);
		// Offset 5 of a 2-item union is empty.
		expect(page.items).toEqual([]);

		const first = await service.findPublicListing({ gate: "public" } as never, 5, 0);
		expect(first.items.map((i) => i.id)).toEqual([900, published.id]);
		expect(first.items[1].geometry).toEqual(published.geometry as [number, number][]);
	});

	it("drops items whose path misses the viewport, keeping those without enough geometry to tell", async () => {
		const inside = makeRoute({ visibility: "public", publishedAt: new Date("2026-11-03T00:00:00Z") });
		const outside = makeRoute({
			visibility: "public",
			publishedAt: new Date("2026-11-02T00:00:00Z"),
			geometry: [
				[10, 45],
				[10.1, 45.1],
			],
		});
		const { service } = makeService({
			routes: [inside, outside],
			external: {
				items: [
					external(900, { updatedAt: "2026-11-05T00:00:00.000Z" }, [
						[10, 45],
						[10.1, 45.1],
					]),
					external(901, { updatedAt: "2026-11-04T00:00:00.000Z" }, [[10, 45]]),
				],
				total: 2,
			},
		});

		const page = await service.findPublicListing({ gate: "public", bbox: "3.6,51.0,3.9,51.2" } as never, 10, 0);

		expect(page.items.map((i) => i.id)).toEqual([901, inside.id]);
		// Total is the SQL count, before the exact viewport check.
		expect(page.total).toBe(4);
	});
});
