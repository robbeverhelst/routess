import { describe, expect, it } from "bun:test";

import type { EntityManager, EntityRepository } from "@mikro-orm/core";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { CollectionsService } from "src/collections/collections.service";
import type { AppConfig } from "src/config/app-config";
import type { Collection } from "src/entities/collection.entity";
import type { Route, RouteVisibility } from "src/entities/route.entity";
import type { EntitlementsService } from "src/entitlements/entitlements.service";
import { ProRequiredException } from "src/entitlements/pro-gate.exception";

// CollectionsService through its interface, on fake repositories, a fake
// EntityManager and a fake EntitlementsService. The database path runs in
// collections.integration.spec.ts; this pins what the service decides on top
// of it: who may read a Collection by id or by token, which members a viewer
// sees, the membership diff and where the Pro gate (ADR 0039) sits.

const SALT = "test-salt";
const OWNER_ID = 7;
const STRANGER_ID = 99;

function owner() {
	const serialized = { id: OWNER_ID, name: "Jane", handle: "jane", avatar: null, email: "jane@test.dev" };
	return { ...serialized, toJSON: () => serialized };
}

// A member Route as the ORM hands it over: wrap(route) is the entity itself
// outside an EntityManager, so the fake carries the helper's isInitialized.
function route(id: number, visibility: RouteVisibility, extra: Record<string, unknown> = {}) {
	return {
		id,
		name: `Route ${id}`,
		visibility,
		tags: [],
		shareToken: `route-token-${id}`,
		waypoints: [],
		geometry: [],
		createdAt: new Date("2026-11-01T08:00:00Z"),
		updatedAt: new Date("2026-11-02T08:00:00Z"),
		user: owner(),
		deletedAt: undefined as Date | undefined,
		isInitialized: () => true,
		...extra,
	};
}

type FakeRoute = ReturnType<typeof route>;
interface FakePivot {
	route: FakeRoute;
	position: number;
}

function pivots(items: FakePivot[]) {
	const list = [...items];
	return {
		list,
		getItems: () => [...list],
		add: (item: FakePivot) => {
			list.push(item);
		},
		remove: (item: FakePivot) => {
			list.splice(list.indexOf(item), 1);
		},
	};
}

function collection(visibility: RouteVisibility, members: FakePivot[] = [], extra: Record<string, unknown> = {}) {
	return {
		id: 1,
		name: "Weekend rides",
		description: "Saturday loops",
		visibility,
		shareToken: "collection-token",
		user: owner(),
		routes: pivots(members),
		createdAt: new Date("2026-11-10T08:00:00Z"),
		updatedAt: new Date("2026-11-11T08:00:00Z"),
		deletedAt: undefined as Date | undefined,
		...extra,
	};
}

type FakeCollection = ReturnType<typeof collection>;

interface Fakes {
	found?: FakeCollection | null;
	all?: FakeCollection[];
	ownedRoutes?: Array<{ id: number }>;
	isPro?: boolean;
}

function makeService(fakes: Fakes = {}) {
	const log: string[] = [];
	const calls = {
		findOne: [] as Array<{ where: unknown; options: unknown }>,
		find: [] as Array<{ where: unknown; options: unknown }>,
		routeFind: [] as unknown[],
		assertCan: [] as unknown[][],
		populate: [] as unknown[],
		created: [] as unknown[],
	};
	const collectionRepository = {
		findOne: async (where: unknown, options: unknown) => {
			calls.findOne.push({ where, options });
			log.push("findOne");
			return fakes.found === undefined ? null : fakes.found;
		},
		find: async (where: unknown, options: unknown) => {
			calls.find.push({ where, options });
			return fakes.all ?? [];
		},
		create: (data: Record<string, unknown>) => {
			const created = collection(data.visibility as RouteVisibility, [], {
				...data,
				id: 5,
				user: { id: data.user },
			});
			calls.created.push(data);
			return created;
		},
		assign: (target: object, data: object) => Object.assign(target, data),
	} as unknown as EntityRepository<Collection>;
	const routeRepository = {
		find: async (where: unknown) => {
			calls.routeFind.push(where);
			log.push("routeFind");
			return fakes.ownedRoutes ?? [];
		},
	} as unknown as EntityRepository<Route>;
	const em = {
		persist: (entity: { user?: unknown }) => ({
			flush: async () => {
				log.push("flush");
				return entity;
			},
		}),
		populate: async (entity: { user?: unknown }, paths: unknown) => {
			calls.populate.push(paths);
			if (paths && (paths as string[]).includes("user")) entity.user = owner();
		},
		// The new pivot row; the populate after the flush loads its Route.
		create: (_entity: unknown, data: Record<string, unknown>) => ({
			...data,
			route: route(data.route as number, "public"),
		}),
	} as unknown as EntityManager;
	const entitlements = {
		assertCan: async (...args: unknown[]) => {
			calls.assertCan.push(args);
			log.push("assertCan");
			if (fakes.isPro === false) throw new ProRequiredException("collections");
		},
	} as unknown as EntitlementsService;
	const config = { analytics: { salt: SALT } } as unknown as AppConfig;
	const service = new CollectionsService(collectionRepository, routeRepository, em, config, entitlements);
	return { service, calls, log };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

describe("CollectionsService.findAll", () => {
	it("reads the owner's Collections newest first with their members and owner", async () => {
		const { service, calls } = makeService();

		await service.findAll(OWNER_ID);

		expect(calls.find).toEqual([
			{
				where: { user: OWNER_ID },
				options: { populate: ["user", "routes", "routes.route"], orderBy: { createdAt: "DESC" } },
			},
		]);
	});

	it("shows the owner every live member, private included, ordered by position", async () => {
		const c = collection("private", [
			{ route: route(3, "public"), position: 2 },
			{ route: route(1, "private"), position: 0 },
			{ route: route(2, "unlisted"), position: 1 },
		]);
		const { service } = makeService({ all: [c] });

		const [dto] = await service.findAll(OWNER_ID);

		expect(dto?.routeIds).toEqual([1, 2, 3]);
		expect(dto?.routeCount).toBe(3);
	});

	it("drops a soft-deleted member and one the ORM left as an unloaded reference (ADR 0012)", async () => {
		const c = collection("public", [
			{ route: route(1, "public"), position: 0 },
			{ route: route(2, "public", { deletedAt: new Date() }), position: 1 },
			{ route: route(3, "public", { isInitialized: () => false }), position: 2 },
		]);
		const { service } = makeService({ all: [c] });

		const [dto] = await service.findAll(OWNER_ID);

		expect(dto?.routeIds).toEqual([1]);
		expect(dto?.routeCount).toBe(1);
	});

	it("answers the list shape: share token, public owner, ISO dates, no route bodies", async () => {
		const { service } = makeService({ all: [collection("unlisted")] });

		const [dto] = await service.findAll(OWNER_ID);

		expect(dto).toEqual({
			id: 1,
			name: "Weekend rides",
			description: "Saturday loops",
			visibility: "unlisted",
			routeIds: [],
			routeCount: 0,
			shareToken: "collection-token",
			user: expect.objectContaining({ id: OWNER_ID, name: "Jane", handle: "jane" }),
			createdAt: "2026-11-10T08:00:00.000Z",
			updatedAt: "2026-11-11T08:00:00.000Z",
		});
		expect(dto?.user).not.toHaveProperty("email");
	});
});

describe("CollectionsService.create", () => {
	it("asks for the collections Feature before writing anything", async () => {
		const { service, calls, log } = makeService();

		await service.create({ name: "New" }, OWNER_ID);

		expect(calls.assertCan).toEqual([[{ id: OWNER_ID }, "collections"]]);
		expect(log).toEqual(["assertCan", "flush"]);
	});

	it("a free User is refused with ProRequired and nothing is created", async () => {
		const { service, calls, log } = makeService({ isPro: false });

		const error = await rejection(service.create({ name: "New" }, OWNER_ID));

		expect(error).toBeInstanceOf(ProRequiredException);
		expect(calls.created).toEqual([]);
		expect(log).toEqual(["assertCan"]);
	});

	it("defaults to private and populates the owner for the response", async () => {
		const { service, calls } = makeService();

		const dto = await service.create({ name: "New", description: "d" }, OWNER_ID);

		expect(calls.created).toEqual([{ name: "New", description: "d", visibility: "private", user: OWNER_ID }]);
		expect(calls.populate).toEqual([["user"]]);
		expect(dto).toMatchObject({ name: "New", visibility: "private", routeIds: [], routeCount: 0 });
		expect(dto.user.handle).toBe("jane");
	});

	it("keeps an explicit visibility", async () => {
		const { service, calls } = makeService();

		await service.create({ name: "New", visibility: "public" }, OWNER_ID);

		expect(calls.created).toEqual([expect.objectContaining({ visibility: "public" })]);
	});
});

describe("CollectionsService.findOne (by id)", () => {
	it("populates members and their owners", async () => {
		const { service, calls } = makeService({ found: collection("public") });

		await service.findOne(1, null);

		expect(calls.findOne).toEqual([
			{ where: { id: 1 }, options: { populate: ["user", "routes", "routes.route", "routes.route.user"] } },
		]);
	});

	it("404s a missing Collection", async () => {
		const { service } = makeService({ found: null });

		const error = await rejection(service.findOne(1, OWNER_ID));

		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("Collection with ID 1 not found");
	});

	it.each([
		["private", null],
		["private", STRANGER_ID],
		["unlisted", null],
		["unlisted", STRANGER_ID],
	] as const)(
		"404s a %s Collection for viewer %p with the missing message (no existence leak)",
		async (visibility, viewer) => {
			const { service } = makeService({ found: collection(visibility) });

			const error = await rejection(service.findOne(1, viewer));

			expect(error).toBeInstanceOf(NotFoundException);
			expect((error as Error).message).toBe("Collection with ID 1 not found");
		},
	);

	it.each(["private", "unlisted", "public"] as const)("serves the owner a %s Collection", async (visibility) => {
		const { service } = makeService({ found: collection(visibility) });

		expect((await service.findOne(1, OWNER_ID)).visibility).toBe(visibility);
	});

	it("serves a public Collection to anyone, hiding private members but not unlisted ones", async () => {
		const c = collection("public", [
			{ route: route(1, "public"), position: 0 },
			{ route: route(2, "private"), position: 1 },
			{ route: route(3, "unlisted"), position: 2 },
		]);
		const { service } = makeService({ found: c });

		const dto = await service.findOne(1, null);

		expect(dto.routeIds).toEqual([1, 3]);
		expect(dto.routeCount).toBe(2);
		expect(dto.routes.map((r) => r.id)).toEqual([1, 3]);
	});

	it("gives a stranger the stranger shape of each member: no member share token (ADR 0027)", async () => {
		const c = collection("public", [{ route: route(3, "unlisted"), position: 0 }]);
		const { service } = makeService({ found: c });

		const [member] = (await service.findOne(1, STRANGER_ID)).routes;

		expect(member?.id).toBe(3);
		expect(member?.shareToken).toBeUndefined();
	});

	it("gives the owner each member's share token", async () => {
		const c = collection("private", [{ route: route(3, "unlisted"), position: 0 }]);
		const { service } = makeService({ found: c });

		const [member] = (await service.findOne(1, OWNER_ID)).routes;

		expect(member?.shareToken).toBe("route-token-3");
	});

	it("still hands out the Collection's own share token to a stranger reading a public Collection", async () => {
		const { service } = makeService({ found: collection("public") });

		expect((await service.findOne(1, STRANGER_ID)).shareToken).toBe("collection-token");
	});
});

describe("CollectionsService.findOneByShareToken", () => {
	it("looks the Collection up by its token", async () => {
		const { service, calls } = makeService({ found: collection("unlisted") });

		await service.findOneByShareToken("collection-token", null);

		expect(calls.findOne[0]?.where).toEqual({ shareToken: "collection-token" });
	});

	it.each(["unlisted", "public"] as const)("serves a %s Collection to anyone holding the token", async (visibility) => {
		const { service } = makeService({ found: collection(visibility) });

		expect((await service.findOneByShareToken("collection-token", null)).visibility).toBe(visibility);
	});

	it("404s a private Collection even for its owner holding the token", async () => {
		const { service } = makeService({ found: collection("private") });

		const error = await rejection(service.findOneByShareToken("collection-token", OWNER_ID));

		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("Collection not found");
	});

	it("404s an unknown token with the same message", async () => {
		const { service } = makeService({ found: null });

		expect(((await rejection(service.findOneByShareToken("nope", null))) as Error).message).toBe(
			"Collection not found",
		);
	});

	it("hides private members from a link holder who is not the owner", async () => {
		const c = collection("unlisted", [
			{ route: route(1, "private"), position: 0 },
			{ route: route(2, "unlisted"), position: 1 },
		]);
		const { service } = makeService({ found: c });

		expect((await service.findOneByShareToken("collection-token", null)).routeIds).toEqual([2]);
	});
});

describe("CollectionsService.update and remove", () => {
	it("update reads only the caller's own Collection and 404s anyone else's", async () => {
		const { service, calls } = makeService({ found: null });

		const error = await rejection(service.update(1, { name: "x" }, STRANGER_ID));

		expect(error).toBeInstanceOf(NotFoundException);
		expect(calls.findOne[0]).toEqual({
			where: { id: 1, user: STRANGER_ID },
			options: { populate: ["user", "routes", "routes.route"] },
		});
	});

	it("update assigns the dto and flushes, without the Pro gate", async () => {
		const c = collection("private");
		const { service, calls, log } = makeService({ found: c, isPro: false });

		const dto = await service.update(1, { name: "Renamed", visibility: "public" }, OWNER_ID);

		expect(dto).toMatchObject({ name: "Renamed", visibility: "public" });
		expect(calls.assertCan).toEqual([]);
		expect(log).toEqual(["findOne", "flush"]);
	});

	it("remove soft-deletes the caller's Collection, without the Pro gate", async () => {
		const c = collection("private");
		const { service, calls, log } = makeService({ found: c, isPro: false });

		await service.remove(1, OWNER_ID);

		expect(c.deletedAt).toBeInstanceOf(Date);
		expect(calls.assertCan).toEqual([]);
		expect(log).toEqual(["findOne", "flush"]);
	});

	it("remove 404s a Collection the caller does not own", async () => {
		const { service } = makeService({ found: null });

		expect(await rejection(service.remove(1, STRANGER_ID))).toBeInstanceOf(NotFoundException);
	});
});

describe("CollectionsService.setRoutes", () => {
	it("refuses duplicate routeIds before reading anything", async () => {
		const { service, log } = makeService({ found: collection("private") });

		const error = await rejection(service.setRoutes(1, { routeIds: [1, 2, 1] }, OWNER_ID));

		expect(error).toBeInstanceOf(BadRequestException);
		expect((error as Error).message).toBe("routeIds must not contain duplicates");
		expect(log).toEqual([]);
	});

	it("404s a Collection the caller does not own", async () => {
		const { service } = makeService({ found: null });

		expect(await rejection(service.setRoutes(1, { routeIds: [1] }, STRANGER_ID))).toBeInstanceOf(NotFoundException);
	});

	it("refuses a Route that is not the caller's (missing from the owned read)", async () => {
		const { service, calls } = makeService({ found: collection("private"), ownedRoutes: [{ id: 1 }] });

		const error = await rejection(service.setRoutes(1, { routeIds: [1, 2] }, OWNER_ID));

		expect(error).toBeInstanceOf(BadRequestException);
		expect((error as Error).message).toBe("routeIds must reference your own routes");
		expect(calls.routeFind).toEqual([{ id: { $in: [1, 2] }, user: OWNER_ID }]);
	});

	it("adding a Route asks for the collections Feature; a free User is refused before anything changes", async () => {
		const c = collection("private", [{ route: route(1, "public"), position: 0 }]);
		const { service, calls, log } = makeService({ found: c, ownedRoutes: [{ id: 1 }, { id: 2 }], isPro: false });

		const error = await rejection(service.setRoutes(1, { routeIds: [1, 2] }, OWNER_ID));

		expect(error).toBeInstanceOf(ProRequiredException);
		expect(calls.assertCan).toEqual([[{ id: OWNER_ID }, "collections"]]);
		expect(c.routes.list.map((p) => p.route.id)).toEqual([1]);
		expect(log).not.toContain("flush");
	});

	it("a free User may still reorder and take Routes out (ADR 0039)", async () => {
		const c = collection("private", [
			{ route: route(1, "public"), position: 0 },
			{ route: route(2, "public"), position: 1 },
			{ route: route(3, "public"), position: 2 },
		]);
		const { service, calls } = makeService({ found: c, ownedRoutes: [{ id: 3 }, { id: 1 }], isPro: false });

		const dto = await service.setRoutes(1, { routeIds: [3, 1] }, OWNER_ID);

		expect(calls.assertCan).toEqual([]);
		expect(dto.routeIds).toEqual([3, 1]);
		expect(c.routes.list.map((p) => [p.route.id, p.position])).toEqual([
			[1, 1],
			[3, 0],
		]);
	});

	it("diffs in place: keeps existing pivot rows, adds new ones at their index, then populates owners", async () => {
		const kept = { route: route(1, "public"), position: 0 };
		const c = collection("private", [kept, { route: route(2, "public"), position: 1 }]);
		const { service, calls, log } = makeService({ found: c, ownedRoutes: [{ id: 4 }, { id: 1 }] });

		await service.setRoutes(1, { routeIds: [4, 1] }, OWNER_ID);

		expect(c.routes.list).toHaveLength(2);
		expect(c.routes.list).toContain(kept);
		expect(kept.position).toBe(1);
		const added = c.routes.list.find((p) => p.route.id === 4);
		expect(added).toMatchObject({ collection: c, position: 0 });
		expect(log).toEqual(["findOne", "routeFind", "assertCan", "flush"]);
		expect(calls.populate).toEqual([["routes.route.user"]]);
	});

	it("an empty list empties the Collection without the Pro gate", async () => {
		const c = collection("private", [{ route: route(1, "public"), position: 0 }]);
		const { service, calls } = makeService({ found: c, ownedRoutes: [], isPro: false });

		const dto = await service.setRoutes(1, { routeIds: [] }, OWNER_ID);

		expect(dto.routeIds).toEqual([]);
		expect(c.routes.list).toEqual([]);
		expect(calls.assertCan).toEqual([]);
	});
});
