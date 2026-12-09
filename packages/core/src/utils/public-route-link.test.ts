import { describe, expect, it } from "bun:test";

import { isRouteIndexable } from "./indexability";
import { externalRouteLink, publicRouteLink } from "./public-route-link";
import { parseRouteSlugId } from "./slug";

const token = "0123456789abcdef0123456789abcdef";

const base = {
	id: 42,
	name: "Kastelenroute Gent",
	shareToken: token,
	distance: 45_000,
	description: "A long loop past three castles south of Ghent.",
	tags: ["gravel"],
};

describe("publicRouteLink", () => {
	it("returns null for a private Route", () => {
		expect(publicRouteLink({ ...base, visibility: "private" })).toBeNull();
	});

	it("addresses an unlisted Route by its share token and never indexes it", () => {
		const link = publicRouteLink({ ...base, visibility: "unlisted" });
		expect(link).toEqual({ ref: token, slugId: `kastelenroute-gent-${token}`, indexable: false });
		expect(parseRouteSlugId(link?.slugId ?? "")).toEqual({ slug: "kastelenroute-gent", token });
	});

	it("has no link for an unlisted Route without its token", () => {
		expect(publicRouteLink({ ...base, visibility: "unlisted", shareToken: undefined })).toBeNull();
	});

	it("addresses a public Route by its id, with or without its token", () => {
		expect(publicRouteLink({ ...base, visibility: "public", shareToken: undefined })?.slugId).toBe(
			"kastelenroute-gent-42",
		);
		const link = publicRouteLink({ ...base, visibility: "public" });
		expect(link?.ref).toBe(42);
		expect(link?.slugId).toBe("kastelenroute-gent-42");
		expect(parseRouteSlugId(link?.slugId ?? "")).toEqual({ slug: "kastelenroute-gent", id: 42 });
	});

	it("indexes a public Route only when it passes the quality gate", () => {
		const good = { ...base, visibility: "public" as const };
		expect(publicRouteLink(good)?.indexable).toBe(true);
		expect(publicRouteLink(good)?.indexable).toBe(isRouteIndexable(good));

		const short = { ...good, distance: 500 };
		expect(publicRouteLink(short)?.indexable).toBe(false);
		expect(publicRouteLink(short)?.indexable).toBe(isRouteIndexable(short));

		const untitled = { ...good, name: "Untitled route", description: null, tags: [] };
		expect(publicRouteLink(untitled)?.indexable).toBe(false);
	});
});

describe("externalRouteLink", () => {
	it("uses the -x{id} tail and the quality gate", () => {
		const link = externalRouteLink({ ...base, id: 7, name: "Via Romea" });
		expect(link).toEqual({ ref: "x7", slugId: "via-romea-x7", indexable: true });
		expect(parseRouteSlugId(link.slugId)).toEqual({ slug: "via-romea", externalId: 7 });
	});

	it("is not indexable below the quality bar", () => {
		expect(externalRouteLink({ id: 7, name: "Via Romea", distance: 10 }).indexable).toBe(false);
	});
});
