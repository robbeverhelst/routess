import { describe, expect, it } from "bun:test";

import { type EntityManager, type EntityRepository, UniqueConstraintViolationException } from "@mikro-orm/core";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { buildRouteSlugId } from "@routess/core";

import { DomainException } from "../common/exceptions/domain.exception";
import type { AppConfig } from "../config/app-config";
import type { EmailService } from "../email/email.service";
import type { Follow } from "../entities/follow.entity";
import type { RouteShare } from "../entities/route-share.entity";
import { Route } from "../entities/route.entity";
import type { User } from "../entities/user.entity";
import { RouteAccess } from "../routes/route-access";
import type { RouteOrigin, RouteWriter } from "../routes/route-writer";
import { SocialService } from "./social.service";

// SocialService on an in-memory store. The repositories understand the
// handful of operators the service uses ($in, $ne, $gt, $gte, $like,
// $ilike, $and, $or) well enough to answer like Postgres would for these
// fixtures; ordering, limits and the soft-delete filter are SQL's job and
// run in the social integration suite, so here they are asserted as
// options, not applied.

type Where = Record<string, unknown>;
const RELATIONS = new Set(["follower", "followee", "sender", "recipient", "route", "user"]);

// SQL LIKE → RegExp: % and _ are wildcards unless escaped with a backslash.
function likeToRegExp(pattern: string, flags: string): RegExp {
	let body = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "\\" && i + 1 < pattern.length) body += RegExp.escape(pattern[++i]);
		else if (c === "%") body += ".*";
		else if (c === "_") body += ".";
		else body += RegExp.escape(c);
	}
	return new RegExp(`^${body}$`, flags);
}

function matchValue(actual: unknown, condition: unknown): boolean {
	if (condition === null) return actual == null;
	if (condition && typeof condition === "object" && !(condition instanceof Date)) {
		return Object.entries(condition).every(([op, value]) => {
			switch (op) {
				case "$in":
					return (value as unknown[]).includes(actual);
				case "$ne":
					return value === null ? actual != null : actual !== value;
				case "$gt":
					return actual instanceof Date && actual > (value as Date);
				case "$gte":
					return actual instanceof Date && actual >= (value as Date);
				case "$like":
					return likeToRegExp(value as string, "").test(String(actual));
				case "$ilike":
					return likeToRegExp(value as string, "i").test(String(actual));
				default:
					throw new Error(`unsupported operator ${op}`);
			}
		});
	}
	return actual === condition;
}

function matches(entity: Record<string, unknown>, where: Where): boolean {
	return Object.entries(where).every(([key, condition]) => {
		if (key === "$and") return (condition as Where[]).every((w) => matches(entity, w));
		if (key === "$or") return (condition as Where[]).some((w) => matches(entity, w));
		const actual = RELATIONS.has(key) ? (entity[key] as { id: number } | undefined)?.id : entity[key];
		return matchValue(actual, condition);
	});
}

function makeUser(id: number, handle: string, fields: Partial<User> = {}): User {
	return {
		id,
		handle,
		name: handle[0].toUpperCase() + handle.slice(1),
		avatar: undefined,
		email: `${handle}@test.dev`,
		preferences: {},
		...fields,
	} as unknown as User;
}

function makeRoute(id: number, user: User, fields: Partial<Route> = {}): Route {
	const serializedUser = { id: user.id, name: user.name, handle: user.handle, avatar: user.avatar };
	return Object.assign(new Route(), {
		id,
		name: `Route ${id}`,
		activity: "cycle",
		visibility: "unlisted",
		tags: ["gravel"],
		distance: 12_000,
		shareToken: `token-${id}`,
		waypoints: [],
		createdAt: new Date("2026-11-01T00:00:00Z"),
		updatedAt: new Date("2026-11-01T00:00:00Z"),
		user: { ...serializedUser, toJSON: () => serializedUser },
		...fields,
	} as Partial<Route>);
}

interface Store {
	users: User[];
	routes: Route[];
	follows: Follow[];
	shares: RouteShare[];
}

function makeService(seed: Partial<Store> = {}, options: { emailFails?: boolean; flushFails?: Error } = {}) {
	const store: Store = { users: [], routes: [], follows: [], shares: [], ...seed };
	const calls = {
		find: [] as Array<{ repo: string; where: Where; options: unknown }>,
		findAndCount: [] as Array<{ where: Where; options: unknown }>,
		count: [] as Array<{ repo: string; where: Where }>,
		flushed: [] as unknown[],
		removed: [] as unknown[],
		emails: [] as Array<{ to: string; payload: Record<string, unknown> }>,
		writer: [] as Array<{ ownerId: number; origin: RouteOrigin }>,
	};
	let nextId = 1000;
	const userById = (id: number) => store.users.find((u) => u.id === id);

	function repository<T extends object>(name: keyof Store, create?: (data: Where) => T) {
		const rows = () => store[name] as unknown as Array<Record<string, unknown>>;
		return {
			findOne: async (where: Where) => rows().find((r) => matches(r, where)) ?? null,
			findOneOrFail: async (where: Where) => {
				const found = rows().find((r) => matches(r, where));
				if (!found) throw new Error(`${name} not found`);
				return found;
			},
			find: async (where: Where, findOptions?: unknown) => {
				calls.find.push({ repo: name, where, options: findOptions });
				return rows().filter((r) => matches(r, where));
			},
			findAndCount: async (where: Where, findOptions?: unknown) => {
				calls.findAndCount.push({ where, options: findOptions });
				const found = rows().filter((r) => matches(r, where));
				return [found, found.length];
			},
			count: async (where: Where) => {
				calls.count.push({ repo: name, where });
				return rows().filter((r) => matches(r, where)).length;
			},
			create: (data: Where) => {
				const entity = create ? create(data) : data;
				return entity;
			},
		} as unknown as EntityRepository<T>;
	}

	const followRepository = repository<Follow>("follows", (data) => {
		const follow = {
			id: nextId++,
			follower: userById(data.follower as number),
			followee: userById(data.followee as number),
			createdAt: new Date(),
		};
		return follow as unknown as Follow;
	});
	const shareRepository = repository<RouteShare>("shares", (data) => {
		const share = {
			id: nextId++,
			sender: userById(data.sender as number),
			recipient: userById(data.recipient as number),
			route: store.routes.find((r) => r.id === data.route),
			message: data.message,
			createdAt: new Date("2026-12-01T12:00:00Z"),
		};
		return share as unknown as RouteShare;
	});

	const em = {
		persist: (entity: Record<string, unknown>) => ({
			flush: async () => {
				if (options.flushFails) throw options.flushFails;
				calls.flushed.push(entity);
				if ("follower" in entity && !store.follows.includes(entity as never)) store.follows.push(entity as never);
				if ("recipient" in entity && !store.shares.includes(entity as never)) store.shares.push(entity as never);
			},
		}),
		remove: (entity: never) => ({
			flush: async () => {
				calls.removed.push(entity);
				store.follows = store.follows.filter((f) => f !== entity);
				store.shares = store.shares.filter((s) => s !== entity);
			},
		}),
	} as unknown as EntityManager;

	const emailService = {
		sendRouteShareEmail: async (to: string, payload: Record<string, unknown>) => {
			if (options.emailFails) throw new Error("smtp down");
			calls.emails.push({ to, payload });
		},
	} as unknown as EmailService;

	const writer = {
		create: async (ownerId: number, origin: RouteOrigin) => {
			calls.writer.push({ ownerId, origin });
			const owner = userById(ownerId) as User;
			return makeRoute(nextId++, owner, { name: "Copy", visibility: "private" });
		},
	} as unknown as RouteWriter;

	const config = {
		app: { frontendUrl: "https://app.test", publicSiteUrl: "https://routess.test" },
		analytics: { salt: "salt" },
	} as AppConfig;

	const routes = repository<Route>("routes");
	const service = new SocialService(
		repository<User>("users"),
		routes,
		followRepository,
		shareRepository,
		em,
		emailService,
		config,
		writer,
		new RouteAccess(routes as never),
	);
	return { service, store, calls };
}

const alice = () => makeUser(1, "alice");
const bob = () => makeUser(2, "bob");
const carol = () => makeUser(3, "carol");

async function expectDomainConflict(promise: Promise<unknown>, reason: string) {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(DomainException);
	expect((error as DomainException).getStatus()).toBe(409);
	expect((error as DomainException).code).toBe("CONFLICT");
	expect((error as DomainException).details).toEqual({ reason });
}

describe("SocialService follows", () => {
	it("follows a profile by handle, idempotently", async () => {
		const a = alice();
		const b = bob();
		const { service, store, calls } = makeService({ users: [a, b] });

		await service.follow(1, "bob");
		await service.follow(1, "bob");

		expect(store.follows).toHaveLength(1);
		expect(store.follows[0].follower).toBe(a);
		expect(store.follows[0].followee).toBe(b);
		expect(calls.flushed).toHaveLength(1);
	});

	it("rejects following yourself and 404s an unknown handle", async () => {
		const { service } = makeService({ users: [alice()] });

		await expect(service.follow(1, "alice")).rejects.toBeInstanceOf(BadRequestException);
		await expect(service.follow(1, "nobody")).rejects.toThrow("Profile @nobody not found");
		await expect(service.follow(1, "nobody")).rejects.toBeInstanceOf(NotFoundException);
	});

	it("treats a concurrent duplicate follow as done, and rethrows other flush errors", async () => {
		const duplicate = makeService(
			{ users: [alice(), bob()] },
			{ flushFails: new UniqueConstraintViolationException(new Error("duplicate key")) },
		);
		await expect(duplicate.service.follow(1, "bob")).resolves.toBeUndefined();

		const broken = new Error("db down");
		const failing = makeService({ users: [alice(), bob()] }, { flushFails: broken });
		await expect(failing.service.follow(1, "bob")).rejects.toBe(broken);
	});

	it("unfollows an existing follow and ignores a missing one", async () => {
		const a = alice();
		const b = bob();
		const follow = { id: 1, follower: a, followee: b, createdAt: new Date() } as unknown as Follow;
		const { service, store, calls } = makeService({ users: [a, b], follows: [follow] });

		await service.unfollow(1, "bob");
		await service.unfollow(1, "bob");

		expect(store.follows).toEqual([]);
		expect(calls.removed).toEqual([follow]);
		await expect(service.unfollow(1, "nobody")).rejects.toBeInstanceOf(NotFoundException);
	});

	it("lists both directions as profile summaries, newest first per SQL", async () => {
		const a = alice();
		const b = makeUser(2, "bob", { avatar: "https://a.test/b.png" } as Partial<User>);
		const c = carol();
		const { service, calls } = makeService({
			users: [a, b, c],
			follows: [
				{ id: 1, follower: a, followee: b, createdAt: new Date() },
				{ id: 2, follower: c, followee: a, createdAt: new Date() },
			] as unknown as Follow[],
		});

		const result = await service.listFollows(1);

		expect(result).toEqual({
			following: [{ handle: "bob", name: "Bob", avatar: "https://a.test/b.png" }],
			followers: [{ handle: "carol", name: "Carol", avatar: null }],
		});
		expect(calls.find.map((c) => c.options)).toEqual([
			{ populate: ["followee"], orderBy: { createdAt: "DESC" } },
			{ populate: ["follower"], orderBy: { createdAt: "DESC" } },
		]);
	});
});

describe("SocialService.feed", () => {
	it("is empty without follows, without querying routes", async () => {
		const { service, calls } = makeService({ users: [alice()] });

		expect(await service.feed(1, 20, 0)).toEqual({ items: [], total: 0 });
		expect(calls.findAndCount).toEqual([]);
	});

	it("lists followed profiles' published public routes with their author", async () => {
		const a = alice();
		const b = bob();
		const c = carol();
		const published = makeRoute(10, b, { visibility: "public", publishedAt: new Date("2026-11-05T00:00:00Z") });
		const { service, calls } = makeService({
			users: [a, b, c],
			follows: [{ id: 1, follower: a, followee: b, createdAt: new Date() }] as unknown as Follow[],
			routes: [
				published,
				makeRoute(11, b, { visibility: "unlisted", publishedAt: new Date() }),
				makeRoute(12, b, { visibility: "public" }),
				makeRoute(13, c, { visibility: "public", publishedAt: new Date() }),
			],
		});

		const feed = await service.feed(1, 20, 40);

		expect(calls.findAndCount[0].options).toEqual({
			populate: ["user"],
			orderBy: { publishedAt: "desc nulls last", id: "DESC" },
			limit: 20,
			offset: 40,
		});
		expect(feed.total).toBe(1);
		expect(feed.items).toEqual([
			{
				id: 10,
				slugId: buildRouteSlugId("Route 10", 10),
				name: "Route 10",
				activity: "cycle",
				distance: 12_000,
				duration: null,
				elevationGain: null,
				publishedAt: "2026-11-05T00:00:00.000Z",
				tags: ["gravel"],
				author: { handle: "bob", name: "Bob", avatar: null },
			},
		]);
	});
});

describe("SocialService.createShare", () => {
	it("shares an unlisted route, emailing the recipient a token link", async () => {
		const a = alice();
		const b = bob();
		const route = makeRoute(10, a, { visibility: "unlisted" });
		const { service, store, calls } = makeService({ users: [a, b], routes: [route] });

		const dto = await service.createShare(1, 10, "bob", "Try this one");

		const slugId = buildRouteSlugId("Route 10", "token-10");
		expect(calls.emails).toEqual([
			{
				to: "bob@test.dev",
				payload: {
					senderName: "Alice",
					routeName: "Route 10",
					message: "Try this one",
					url: `https://app.test/r/${slugId}`,
					imageUrl: `https://routess.test/r/${slugId}/og.png`,
				},
			},
		]);
		expect(store.shares).toHaveLength(1);
		expect(store.shares[0].emailedAt).toBeInstanceOf(Date);
		expect(dto).toEqual({
			id: store.shares[0].id,
			sender: { handle: "alice", name: "Alice", avatar: null },
			message: "Try this one",
			route: expect.objectContaining({ id: 10, slugId }),
			unavailable: false,
			readAt: null,
			createdAt: "2026-12-01T12:00:00.000Z",
		});
	});

	it("links a public route by its id, and stores an empty message as none", async () => {
		const a = alice();
		const route = makeRoute(10, a, { visibility: "public" });
		const { service, store, calls } = makeService({ users: [a, bob()], routes: [route] });

		const dto = await service.createShare(1, 10, "bob", "");

		expect(calls.emails[0].payload.url).toBe(`https://app.test/r/${buildRouteSlugId("Route 10", 10)}`);
		expect(store.shares[0].message).toBeUndefined();
		expect(dto.message).toBeNull();
	});

	it("lets anyone share someone else's public route, but not their unlisted one (RouteAccess)", async () => {
		const route = makeRoute(10, carol(), { visibility: "public" });
		const unlisted = makeRoute(11, carol(), { visibility: "unlisted" });
		const { service, store } = makeService({ users: [alice(), bob(), carol()], routes: [route, unlisted] });

		await service.createShare(1, 10, "bob");
		await expect(service.createShare(1, 11, "bob")).rejects.toBeInstanceOf(NotFoundException);

		expect(store.shares).toHaveLength(1);
		expect(store.shares[0].sender.id).toBe(1);
	});

	it("409s the owner of a private route and 404s anyone else", async () => {
		const route = makeRoute(10, alice(), { visibility: "private" });
		const { service, store } = makeService({ users: [alice(), bob(), carol()], routes: [route] });

		await expectDomainConflict(service.createShare(1, 10, "bob"), "route_private");
		await expect(service.createShare(3, 10, "bob")).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.createShare(1, 99, "bob")).rejects.toBeInstanceOf(NotFoundException);
		expect(store.shares).toEqual([]);
	});

	it("rejects sharing with yourself and 404s an unknown recipient", async () => {
		const route = makeRoute(10, alice());
		const { service } = makeService({ users: [alice()], routes: [route] });

		await expect(service.createShare(1, 10, "alice")).rejects.toBeInstanceOf(BadRequestException);
		await expect(service.createShare(1, 10, "nobody")).rejects.toBeInstanceOf(NotFoundException);
	});

	it("skips the email when the recipient opted out", async () => {
		const b = makeUser(2, "bob", { preferences: { emailOnRouteShare: false } } as Partial<User>);
		const { service, store, calls } = makeService({ users: [alice(), b], routes: [makeRoute(10, alice())] });

		await service.createShare(1, 10, "bob");

		expect(calls.emails).toEqual([]);
		expect(store.shares[0].emailedAt).toBeUndefined();
		expect(calls.count).toEqual([]);
	});

	it("emails one share per sender and recipient per hour; later shares land silently", async () => {
		const { service, store, calls } = makeService({
			users: [alice(), bob()],
			routes: [makeRoute(10, alice()), makeRoute(11, alice())],
		});

		await service.createShare(1, 10, "bob");
		await service.createShare(1, 11, "bob");

		expect(calls.emails).toHaveLength(1);
		expect(store.shares).toHaveLength(2);
		expect(store.shares[1].emailedAt).toBeUndefined();
		const window = calls.count[1].where.emailedAt as { $gte: Date };
		expect(Date.now() - window.$gte.getTime()).toBeGreaterThanOrEqual(60 * 60 * 1000 - 1000);
		expect(Date.now() - window.$gte.getTime()).toBeLessThanOrEqual(60 * 60 * 1000 + 1000);
	});

	it("emails again once the last email is over an hour old", async () => {
		const a = alice();
		const b = bob();
		const old = {
			id: 1,
			sender: a,
			recipient: b,
			route: { id: 10 },
			emailedAt: new Date(Date.now() - 61 * 60 * 1000),
			createdAt: new Date(),
		} as unknown as RouteShare;
		const { service, calls } = makeService({ users: [a, b], routes: [makeRoute(10, a)], shares: [old] });

		await service.createShare(1, 10, "bob");

		expect(calls.emails).toHaveLength(1);
	});

	it("still creates the share when the email fails", async () => {
		const { service, store } = makeService(
			{ users: [alice(), bob()], routes: [makeRoute(10, alice())] },
			{ emailFails: true },
		);

		const dto = await service.createShare(1, 10, "bob");

		expect(store.shares).toHaveLength(1);
		expect(store.shares[0].emailedAt).toBeUndefined();
		expect(dto.unavailable).toBe(false);
	});
});

function share(id: number, sender: User, recipient: User, routeId: number, fields: Partial<RouteShare> = {}) {
	return {
		id,
		sender,
		recipient,
		route: { id: routeId },
		createdAt: new Date(`2026-11-${String(10 + id).padStart(2, "0")}T00:00:00Z`),
		...fields,
	} as unknown as RouteShare;
}

describe("SocialService inbox", () => {
	it("lists shares to the user, re-checking each route live", async () => {
		const a = alice();
		const b = bob();
		const { service, calls } = makeService({
			users: [a, b],
			routes: [makeRoute(10, a), makeRoute(11, a, { visibility: "private" })],
			shares: [
				share(1, a, b, 10, { message: "Look", readAt: new Date("2026-11-20T00:00:00Z") }),
				share(2, a, b, 11),
				share(3, a, b, 12),
				share(4, b, a, 10),
			],
		});

		const inbox = await service.inbox(2);

		expect(calls.find[0].options).toEqual({ populate: ["sender"], orderBy: { createdAt: "DESC" }, limit: 100 });
		expect(calls.find[1].where).toEqual({ id: { $in: [10, 11, 12] }, visibility: { $ne: "private" } });
		expect(inbox.map((s) => [s.id, s.unavailable, s.route?.id ?? null])).toEqual([
			[1, false, 10],
			[2, true, null],
			[3, true, null],
		]);
		expect(inbox[0]).toMatchObject({ message: "Look", readAt: "2026-11-20T00:00:00.000Z" });
		expect(inbox[1]).toMatchObject({ message: null, readAt: null });
	});

	it("skips the route lookup for an empty inbox", async () => {
		const { service, calls } = makeService({ users: [alice()] });

		expect(await service.inbox(1)).toEqual([]);
		expect(calls.find).toHaveLength(1);
	});

	it("counts unread shares", async () => {
		const a = alice();
		const b = bob();
		const { service } = makeService({
			users: [a, b],
			shares: [share(1, a, b, 10), share(2, a, b, 10, { readAt: new Date() }), share(3, b, a, 10)],
		});

		expect(await service.unreadCount(2)).toBe(1);
	});

	it("marks a share read once, keeping the first readAt", async () => {
		const a = alice();
		const b = bob();
		const first = new Date("2026-11-20T00:00:00Z");
		const unread = share(1, a, b, 10);
		const read = share(2, a, b, 10, { readAt: first });
		const { service, calls } = makeService({ users: [a, b], shares: [unread, read] });

		await service.markRead(1, 2);
		await service.markRead(2, 2);

		expect(unread.readAt).toBeInstanceOf(Date);
		expect(read.readAt).toBe(first);
		expect(calls.flushed).toEqual([unread]);
	});

	it("only the recipient can mark read, dismiss or copy a share", async () => {
		const a = alice();
		const b = bob();
		const { service } = makeService({ users: [a, b], shares: [share(1, a, b, 10)] });

		await expect(service.markRead(1, 1)).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.dismissShare(1, 1)).rejects.toBeInstanceOf(NotFoundException);
		await expect(service.copyShare(1, 1)).rejects.toBeInstanceOf(NotFoundException);
	});

	it("dismisses a share, leaving the route alone", async () => {
		const a = alice();
		const b = bob();
		const target = share(1, a, b, 10);
		const route = makeRoute(10, a);
		const { service, store } = makeService({ users: [a, b], routes: [route], shares: [target] });

		await service.dismissShare(1, 2);

		expect(store.shares).toEqual([]);
		expect(store.routes).toEqual([route]);
	});

	it("copies a shared route into the recipient's library through RouteWriter", async () => {
		const a = alice();
		const b = bob();
		const source = makeRoute(10, a);
		const { service, calls } = makeService({ users: [a, b], routes: [source], shares: [share(1, a, b, 10)] });

		const copy = await service.copyShare(1, 2);

		expect(calls.writer).toEqual([{ ownerId: 2, origin: { kind: "copy", source } }]);
		expect(copy.name).toBe("Copy");
		expect(copy.user.id).toBe(2);
	});

	it("409s a copy whose route went private or away", async () => {
		const a = alice();
		const b = bob();
		const { service, calls } = makeService({
			users: [a, b],
			routes: [makeRoute(10, a, { visibility: "private" })],
			shares: [share(1, a, b, 10), share(2, a, b, 11)],
		});

		await expectDomainConflict(service.copyShare(1, 2), "route_unavailable");
		await expectDomainConflict(service.copyShare(2, 2), "route_unavailable");
		expect(calls.writer).toEqual([]);
	});
});

describe("SocialService notifications", () => {
	it("merges follows of and shares to the user newest first, with live route names", async () => {
		const a = makeUser(1, "alice", { notificationsSeenAt: new Date("2026-11-12T00:00:00Z") } as Partial<User>);
		const b = bob();
		const c = carol();
		const { service } = makeService({
			users: [a, b, c],
			routes: [makeRoute(10, b), makeRoute(11, b, { visibility: "private" })],
			follows: [
				{ id: 1, follower: c, followee: a, createdAt: new Date("2026-11-13T00:00:00Z") },
				{ id: 2, follower: a, followee: c, createdAt: new Date("2026-11-30T00:00:00Z") },
			] as unknown as Follow[],
			shares: [share(1, b, a, 10), share(4, b, a, 11)],
		});

		const result = await service.notifications(1);

		expect(result).toEqual({
			items: [
				{
					type: "route_share",
					actor: { handle: "bob", name: "Bob", avatar: null },
					shareId: 4,
					routeName: null,
					createdAt: "2026-11-14T00:00:00.000Z",
				},
				{
					type: "follow",
					actor: { handle: "carol", name: "Carol", avatar: null },
					createdAt: "2026-11-13T00:00:00.000Z",
				},
				{
					type: "route_share",
					actor: { handle: "bob", name: "Bob", avatar: null },
					shareId: 1,
					routeName: "Route 10",
					createdAt: "2026-11-11T00:00:00.000Z",
				},
			],
			seenAt: "2026-11-12T00:00:00.000Z",
		});
	});

	it("caps the merged list at 50 and reports a null watermark when never seen", async () => {
		const a = alice();
		const b = bob();
		const follows = Array.from({ length: 30 }, (_, i) => ({
			id: i,
			follower: b,
			followee: a,
			createdAt: new Date(Date.UTC(2026, 10, 1, i)),
		})) as unknown as Follow[];
		const shares = Array.from({ length: 30 }, (_, i) =>
			share(i, b, a, 10, { createdAt: new Date(Date.UTC(2026, 10, 2, i)) }),
		);
		const { service } = makeService({ users: [a, b], follows, shares });

		const result = await service.notifications(1);

		expect(result.items).toHaveLength(50);
		expect(result.items[0].type).toBe("route_share");
		expect(result.seenAt).toBeNull();
	});

	it("counts everything as unseen without a watermark, and only newer items with one", async () => {
		const seenAt = new Date("2026-11-12T00:00:00Z");
		const a = makeUser(1, "alice");
		const b = bob();
		const { service, calls } = makeService({
			users: [a, b],
			follows: [
				{ id: 1, follower: b, followee: a, createdAt: new Date("2026-11-11T00:00:00Z") },
				{ id: 2, follower: b, followee: a, createdAt: new Date("2026-11-13T00:00:00Z") },
			] as unknown as Follow[],
			shares: [share(1, b, a, 10), share(3, b, a, 10)],
		});

		expect(await service.unseenNotificationCount(1)).toBe(4);
		expect(calls.count.map((c) => c.where)).toEqual([{ followee: 1 }, { recipient: 1 }]);

		(a as { notificationsSeenAt?: Date }).notificationsSeenAt = seenAt;
		expect(await service.unseenNotificationCount(1)).toBe(2);
	});

	it("marking notifications seen bumps the watermark without touching share readAt", async () => {
		const a = alice();
		const b = bob();
		const unread = share(1, b, a, 10);
		const { service, calls } = makeService({ users: [a, b], shares: [unread] });

		await service.markNotificationsSeen(1);

		expect((a as { notificationsSeenAt?: Date }).notificationsSeenAt).toBeInstanceOf(Date);
		expect(unread.readAt).toBeUndefined();
		expect(calls.flushed).toEqual([a]);
	});
});

describe("SocialService.searchUsers", () => {
	const users = () => [
		alice(),
		makeUser(2, "alina", { name: "Lina" } as Partial<User>),
		makeUser(3, "bob", { name: "Alfred" } as Partial<User>),
		makeUser(4, "al_x"),
		makeUser(5, "alxx"),
	];

	it("ignores queries shorter than two characters after trimming", async () => {
		const { service, calls } = makeService({ users: users() });

		expect(await service.searchUsers(" a ", 1)).toEqual([]);
		expect(calls.find).toEqual([]);
	});

	it("prefix-matches handle (case-sensitive like) or name (ilike), excluding the viewer", async () => {
		const { service, calls } = makeService({ users: users() });

		const results = await service.searchUsers("  AL ", 1);

		expect(calls.find[0]).toEqual({
			repo: "users",
			where: {
				$and: [{ id: { $ne: 1 } }, { $or: [{ handle: { $like: "al%" } }, { name: { $ilike: "al%" } }] }],
			},
			options: { orderBy: { handle: "ASC" }, limit: 10 },
		});
		expect(results.map((u) => u.handle)).toEqual(["alina", "bob", "al_x", "alxx"]);
	});

	it("escapes LIKE wildcards in the query", async () => {
		const { service, calls } = makeService({ users: users() });

		const results = await service.searchUsers("al_", 1);

		const or = (calls.find[0].where.$and as Where[])[1].$or as Where[];
		expect(or[0]).toEqual({ handle: { $like: "al\\_%" } });
		expect(results.map((u) => u.handle)).toEqual(["al_x"]);
	});
});
