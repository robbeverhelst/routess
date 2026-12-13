import { describe, expect, it } from "bun:test";

import type { EntityRepository } from "@mikro-orm/core";
import { NotFoundException } from "@nestjs/common";
import type { Follow } from "src/entities/follow.entity";
import type { Route } from "src/entities/route.entity";
import type { User } from "src/entities/user.entity";
import { PROFILE_INDEXABLE_MIN_ROUTES, ProfilesService } from "src/profiles/profiles.service";
import type { RouteLibraryService } from "src/route-library/route-library.service";

// ProfilesService through its interface, on fake repositories and a fake
// Route read model. The database path runs in the integration suite
// (`/profiles/:handle` in social.integration.spec.ts); this pins what the
// service does with the answers: the 404, the stats rounding, the
// isFollowing tri-state and the Indexable Profile gate.

const OWNER = { id: 7, handle: "jane", name: "Jane Doe", avatar: "https://cdn.example/jane.png" };

interface Fakes {
	user?: Partial<User> | null;
	users?: Array<Partial<User>>;
	publicRoutes?: Array<Partial<Route>>;
	stats?: { count: number; distance: number; elevationGain: number };
	followers?: number;
	following?: number;
	viewerFollows?: boolean;
	indexableCount?: number;
	indexableOwners?: Map<number, { count: number; updatedAt: unknown }>;
}

function makeService(fakes: Fakes = {}) {
	const calls = {
		userFindOne: [] as unknown[],
		userFind: [] as Array<{ where: unknown; options: unknown }>,
		followCount: [] as unknown[],
		publicByOwner: [] as unknown[][],
		ownerStats: [] as unknown[][],
		indexableCountFor: [] as unknown[],
	};
	const userRepository = {
		findOne: async (where: unknown) => {
			calls.userFindOne.push(where);
			return fakes.user === undefined ? { ...OWNER } : fakes.user;
		},
		find: async (where: unknown, options: unknown) => {
			calls.userFind.push({ where, options });
			return fakes.users ?? [];
		},
	} as unknown as EntityRepository<User>;
	const followRepository = {
		count: async (where: { follower?: number; followee?: number }) => {
			calls.followCount.push(where);
			if (where.follower !== undefined && where.followee !== undefined) return fakes.viewerFollows ? 1 : 0;
			if (where.followee !== undefined) return fakes.followers ?? 0;
			return fakes.following ?? 0;
		},
	} as unknown as EntityRepository<Follow>;
	const routeLibrary = {
		publicByOwner: async (...args: unknown[]) => {
			calls.publicByOwner.push(args);
			return fakes.publicRoutes ?? [];
		},
		ownerStats: async (...args: unknown[]) => {
			calls.ownerStats.push(args);
			return fakes.stats ?? { count: 0, distance: 0, elevationGain: 0 };
		},
		indexableCountFor: async (ownerId: number) => {
			calls.indexableCountFor.push(ownerId);
			return fakes.indexableCount ?? 0;
		},
		indexableOwners: async () => fakes.indexableOwners ?? new Map(),
	} as unknown as RouteLibraryService;
	const service = new ProfilesService(userRepository, followRepository, routeLibrary);
	return { service, calls };
}

describe("ProfilesService.findByHandle", () => {
	it("404s an unknown handle, naming it", async () => {
		const { service, calls } = makeService({ user: null });

		const error = await service.findByHandle("ghost", null).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(NotFoundException);
		expect((error as Error).message).toBe("Profile @ghost not found");
		expect(calls.userFindOne).toEqual([{ handle: "ghost" }]);
		expect(calls.publicByOwner).toEqual([]);
	});

	it("reads the profile view of public Routes and public-scope stats for the owner", async () => {
		const { service, calls } = makeService();

		await service.findByHandle("jane", null);

		expect(calls.publicByOwner).toEqual([[7, "profile"]]);
		expect(calls.ownerStats).toEqual([[7, "public"]]);
		expect(calls.indexableCountFor).toEqual([7]);
	});

	it("answers the public projection: handle, name, avatar, rounded stats, follow counts", async () => {
		const { service } = makeService({
			stats: { count: 4, distance: 12_345.5, elevationGain: 678.4 },
			followers: 3,
			following: 8,
		});

		const profile = await service.findByHandle("jane", null);

		expect(profile).toMatchObject({
			handle: "jane",
			name: "Jane Doe",
			avatar: "https://cdn.example/jane.png",
			stats: { publicRoutes: 4, totalDistance: 12_346, totalElevationGain: 678, followers: 3, following: 8 },
		});
		// No email, no id, no preferences (ProfileResponseDto).
		expect(Object.keys(profile).sort()).toEqual(
			["avatar", "handle", "isFollowing", "isIndexable", "name", "routes", "stats"].sort(),
		);
	});

	it("answers avatar null when the User has none", async () => {
		const { service } = makeService({ user: { ...OWNER, avatar: undefined } });

		expect((await service.findByHandle("jane", null)).avatar).toBeNull();
	});

	it("counts followers as followee = owner and following as follower = owner", async () => {
		const { service, calls } = makeService();

		await service.findByHandle("jane", null);

		expect(calls.followCount).toEqual([{ followee: 7 }, { follower: 7 }]);
	});

	describe("isFollowing", () => {
		it("is null for an anonymous viewer, without asking", async () => {
			const { service, calls } = makeService({ viewerFollows: true });

			expect((await service.findByHandle("jane", null)).isFollowing).toBeNull();
			expect(calls.followCount).toHaveLength(2);
		});

		it("is null for the owner (no self-follow), without asking", async () => {
			const { service, calls } = makeService({ viewerFollows: true });

			expect((await service.findByHandle("jane", 7)).isFollowing).toBeNull();
			expect(calls.followCount).toHaveLength(2);
		});

		it("is true when the viewer follows the owner", async () => {
			const { service, calls } = makeService({ viewerFollows: true });

			expect((await service.findByHandle("jane", 99)).isFollowing).toBe(true);
			expect(calls.followCount).toContainEqual({ follower: 99, followee: 7 });
		});

		it("is false when the viewer does not", async () => {
			const { service } = makeService({ viewerFollows: false });

			expect((await service.findByHandle("jane", 99)).isFollowing).toBe(false);
		});
	});

	describe("isIndexable (Indexable Profile gate)", () => {
		it("needs at least 3 Indexable Routes", () => {
			expect(PROFILE_INDEXABLE_MIN_ROUTES).toBe(3);
		});

		it("is false at 2 Indexable Routes", async () => {
			const { service } = makeService({ indexableCount: 2 });

			expect((await service.findByHandle("jane", null)).isIndexable).toBe(false);
		});

		it("is true at exactly 3", async () => {
			const { service } = makeService({ indexableCount: 3 });

			expect((await service.findByHandle("jane", null)).isIndexable).toBe(true);
		});

		it("counts Indexable Routes, not the public listing: 5 public Routes with 0 Indexable stay noindex", async () => {
			const routes = Array.from({ length: 5 }, (_, i) => ({
				id: i + 1,
				name: `Loop ${i + 1}`,
				visibility: "public" as const,
				tags: [],
			}));
			const { service } = makeService({ publicRoutes: routes, indexableCount: 0 });

			const profile = await service.findByHandle("jane", null);

			expect(profile.routes).toHaveLength(5);
			expect(profile.isIndexable).toBe(false);
		});
	});

	it("maps each public Route to the profile route shape, keeping the read model's order", async () => {
		const publishedAt = new Date("2026-11-20T10:00:00.000Z");
		const { service } = makeService({
			publicRoutes: [
				{
					id: 42,
					name: "Gravel loop around Ghent",
					visibility: "public",
					activity: "cycle",
					distance: 42_000,
					duration: 7200,
					elevationGain: 120,
					publishedAt,
					tags: ["gravel"],
				},
				{ id: 9, name: "Short run", visibility: "public", tags: [] },
			],
		});

		const { routes } = await service.findByHandle("jane", null);

		expect(routes).toEqual([
			{
				id: 42,
				slugId: "gravel-loop-around-ghent-42",
				name: "Gravel loop around Ghent",
				activity: "cycle",
				distance: 42_000,
				duration: 7200,
				elevationGain: 120,
				publishedAt: "2026-11-20T10:00:00.000Z",
				tags: ["gravel"],
			},
			{
				id: 9,
				slugId: "short-run-9",
				name: "Short run",
				activity: null,
				distance: null,
				duration: null,
				elevationGain: null,
				publishedAt: null,
				tags: [],
			},
		]);
	});
});

describe("ProfilesService.findIndexable", () => {
	it("answers [] without reading users when no owner reaches 3 Indexable Routes", async () => {
		const { service, calls } = makeService({
			indexableOwners: new Map([
				[1, { count: 2, updatedAt: new Date() }],
				[2, { count: 1, updatedAt: new Date() }],
			]),
		});

		expect(await service.findIndexable()).toEqual([]);
		expect(calls.userFind).toEqual([]);
	});

	it("reads only the handles of owners at or above the gate, dated by their newest Indexable Route", async () => {
		const { service, calls } = makeService({
			indexableOwners: new Map([
				[1, { count: 3, updatedAt: new Date("2026-11-30T08:00:00.000Z") }],
				[2, { count: 2, updatedAt: new Date("2026-12-01T08:00:00.000Z") }],
				[3, { count: 10, updatedAt: new Date("2026-12-02T08:00:00.000Z") }],
			]),
			users: [
				{ id: 3, handle: "cara" },
				{ id: 1, handle: "abe" },
			],
		});

		const result = await service.findIndexable();

		expect(calls.userFind).toEqual([{ where: { id: { $in: [1, 3] } }, options: { fields: ["id", "handle"] } }]);
		// The users query's order, not the read model's.
		expect(result).toEqual([
			{ handle: "cara", updatedAt: "2026-12-02T08:00:00.000Z" },
			{ handle: "abe", updatedAt: "2026-11-30T08:00:00.000Z" },
		]);
	});

	it("drops an owner the users query does not return (e.g. a soft-deleted User)", async () => {
		const { service } = makeService({
			indexableOwners: new Map([
				[1, { count: 3, updatedAt: new Date("2026-11-30T08:00:00.000Z") }],
				[2, { count: 3, updatedAt: new Date("2026-11-30T08:00:00.000Z") }],
			]),
			users: [{ id: 1, handle: "abe" }],
		});

		expect((await service.findIndexable()).map((p) => p.handle)).toEqual(["abe"]);
	});

	it("dates an entry whose updatedAt is not a Date as now", async () => {
		const { service } = makeService({
			indexableOwners: new Map([[1, { count: 3, updatedAt: "2026-11-30" }]]),
			users: [{ id: 1, handle: "abe" }],
		});
		const before = Date.now();

		const [profile] = await service.findIndexable();

		expect(profile?.handle).toBe("abe");
		const stamped = Date.parse(profile?.updatedAt ?? "");
		expect(stamped).toBeGreaterThanOrEqual(before);
		expect(stamped).toBeLessThanOrEqual(Date.now());
	});
});
