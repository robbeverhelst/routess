import { describe, expect, it } from "bun:test";

import type { EntityRepository } from "@mikro-orm/core";
import { NotFoundException } from "@nestjs/common";
import type { Route, RouteVisibility } from "src/entities/route.entity";
import {
	asViewer,
	mayReadRoute,
	PUBLIC_ROUTE_SQL,
	reachableByLink,
	RouteAccess,
	visibilityRule,
	visibleTo,
} from "src/routes/route-access";

// RouteAccess through its interface on an in-memory repository. The HTTP
// paths that use it run in the route-visibility and social integration specs.

const OWNER = 1;
const STRANGER = 2;
const TOKEN = "0123456789abcdef0123456789abcdef";

function route(visibility: RouteVisibility): Route {
	return { id: 10, shareToken: TOKEN, visibility, user: { id: OWNER } } as unknown as Route;
}

function accessOver(rows: Route[]): RouteAccess {
	const repo = {
		findOne: async (where: { id?: number; shareToken?: string; user?: number }) =>
			rows.find(
				(r) =>
					(where.id === undefined || r.id === where.id) &&
					(where.shareToken === undefined || r.shareToken === where.shareToken) &&
					(where.user === undefined || r.user.id === where.user),
			) ?? null,
	} as unknown as EntityRepository<Route>;
	return new RouteAccess(repo);
}

describe("mayReadRoute", () => {
	const cases: Array<[RouteVisibility, "owner" | "stranger" | "anonymous", "id" | "token", boolean]> = [
		["private", "owner", "id", true],
		["private", "stranger", "id", false],
		["private", "anonymous", "id", false],
		["private", "owner", "token", false],
		["private", "anonymous", "token", false],
		["unlisted", "owner", "id", true],
		["unlisted", "stranger", "id", false],
		["unlisted", "anonymous", "id", false],
		["unlisted", "anonymous", "token", true],
		["public", "stranger", "id", true],
		["public", "anonymous", "id", true],
		["public", "anonymous", "token", true],
	];
	for (const [visibility, who, by, expected] of cases) {
		it(`${visibility} by ${by} for the ${who}: ${expected ? "readable" : "not found"}`, () => {
			const viewer = who === "owner" ? { id: OWNER } : who === "stranger" ? { id: STRANGER } : null;
			expect(mayReadRoute(route(visibility), viewer, by)).toBe(expected);
		});
	}
});

describe("RouteAccess.readable", () => {
	it("serves the owner their private Route by id", async () => {
		const r = route("private");
		expect(await accessOver([r]).readable({ id: OWNER }, { id: 10 })).toBe(r);
	});

	it("404s (never 403) a stranger's unlisted Route by id", async () => {
		const access = accessOver([route("unlisted")]);
		await expect(access.readable({ id: STRANGER }, { id: 10 })).rejects.toBeInstanceOf(NotFoundException);
		await expect(access.readable(null, { id: 10 })).rejects.toBeInstanceOf(NotFoundException);
	});

	it("serves an unlisted Route by token and refuses a private one", async () => {
		await expect(accessOver([route("unlisted")]).readable(null, { shareToken: TOKEN })).resolves.toBeDefined();
		await expect(accessOver([route("private")]).readable(null, { shareToken: TOKEN })).rejects.toBeInstanceOf(
			NotFoundException,
		);
	});

	it("404s a missing Route", async () => {
		await expect(accessOver([]).readable({ id: OWNER }, { id: 10 })).rejects.toBeInstanceOf(NotFoundException);
	});
});

describe("RouteAccess.owned", () => {
	it("serves the owner and 404s anyone else", async () => {
		const access = accessOver([route("public")]);
		await expect(access.owned({ id: OWNER }, 10)).resolves.toBeDefined();
		await expect(access.owned({ id: STRANGER }, 10)).rejects.toBeInstanceOf(NotFoundException);
	});
});

describe("asViewer", () => {
	it("maps a nullable user id to a Viewer", () => {
		expect(asViewer(null)).toBeNull();
		expect(asViewer(7)).toEqual({ id: 7 });
	});
});

describe("list fragments", () => {
	it("visibleTo(null) is public only; a signed-in viewer adds their own Routes", () => {
		expect(visibleTo(null)).toEqual({ visibility: "public" });
		expect(visibleTo({ id: OWNER })).toEqual({ $or: [{ visibility: "public" }, { user: OWNER }] });
	});

	it("the SQL twin names the same predicate as visibleTo(null)", () => {
		expect(PUBLIC_ROUTE_SQL).toBe(`"visibility" = 'public'`);
	});

	it("reachableByLink keeps everything but private, like a share-token read", () => {
		expect(reachableByLink()).toEqual({ visibility: { $ne: "private" } });
		for (const visibility of ["private", "unlisted", "public"] as const) {
			expect(visibility !== "private").toBe(mayReadRoute(route(visibility), null, "token"));
		}
	});
});

describe("visibilityRule", () => {
	it("is the same rule for any three-tier resource (Routes and Collections)", () => {
		for (const visibility of ["private", "unlisted", "public"] as const) {
			for (const viewer of [{ id: OWNER }, { id: STRANGER }, null]) {
				for (const by of ["id", "token"] as const) {
					expect(visibilityRule(OWNER, viewer, visibility, by)).toBe(mayReadRoute(route(visibility), viewer, by));
				}
			}
		}
	});
});
