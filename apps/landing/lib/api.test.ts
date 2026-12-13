import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { INTERNAL_REQUEST_HEADER } from "@routess/core";

import { apiGet, apiGetPage, internalHeaders, REVALIDATE_SECONDS } from "./api";
import { fetchHubRoutes, fetchHubs } from "./hub-api";
import { fetchIndexableProfiles, fetchPublicProfile } from "./profile-api";
import { fetchExternalRoute, fetchPublicRoute } from "./route-api";

type Call = { url: string; init: RequestInit & { next?: { revalidate?: number } } };

const realFetch = globalThis.fetch;
const realKey = process.env.INTERNAL_KEY;
let calls: Call[] = [];

function stubFetch(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(input), init: (init ?? {}) as Call["init"] });
		return new Response(JSON.stringify(body), { status, headers });
	}) as typeof fetch;
}

beforeEach(() => {
	calls = [];
	process.env.INTERNAL_KEY = "k3y";
});

afterEach(() => {
	globalThis.fetch = realFetch;
	if (realKey === undefined) delete process.env.INTERNAL_KEY;
	else process.env.INTERNAL_KEY = realKey;
});

describe("REVALIDATE_SECONDS", () => {
	// No cache over visibility-governed data may outlive the
	// VisibilityPropagation bound (CONTEXT.md, ADR 0032).
	it("keeps the visibility tier within the 60s VisibilityPropagation bound", () => {
		expect(REVALIDATE_SECONDS.visibility).toBeLessThanOrEqual(60);
	});

	it("keeps today's tiers", () => {
		expect(REVALIDATE_SECONDS).toEqual({ visibility: 60, hub: 300, seed: 3600, sitemap: 3600 });
	});
});

describe("apiGet", () => {
	it("owns the base URL, the internal header and the revalidate tier", async () => {
		stubFetch(200, { id: 1 });
		expect(await apiGet<{ id: number }>("/api/v1/x", { freshness: "hub", label: "X fetch" })).toEqual({ id: 1 });
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/x");
		expect(calls[0].init.headers).toEqual({ "x-routess-internal": "k3y" });
		expect(calls[0].init.next).toEqual({ revalidate: 300 });
	});

	it('answers null for a 404 when onMissing is "null"', async () => {
		stubFetch(404);
		expect(await apiGet("/api/v1/x", { freshness: "visibility", label: "X fetch", onMissing: "null" })).toBeNull();
	});

	it("throws on a 404 by default", async () => {
		stubFetch(404);
		await expect(apiGet("/api/v1/x", { freshness: "visibility", label: "X fetch" })).rejects.toThrow(
			"X fetch failed with 404",
		);
	});

	// A 5xx is never "not found": a page must not turn an API blip into a 404.
	it('throws on a 5xx even when onMissing is "null"', async () => {
		stubFetch(500);
		await expect(apiGet("/api/v1/x", { freshness: "visibility", label: "X fetch", onMissing: "null" })).rejects.toThrow(
			"X fetch failed with 500",
		);
	});
});

describe("apiGet with orElse", () => {
	it("answers the fallback for any non-2xx, 404 and 5xx alike", async () => {
		for (const status of [404, 429, 500, 503]) {
			stubFetch(status);
			expect(await apiGet<number[]>("/api/v1/x", { freshness: "hub", label: "X fetch", orElse: [] })).toEqual([]);
		}
	});

	it("still parses a 2xx body", async () => {
		stubFetch(200, [1]);
		expect(await apiGet<number[]>("/api/v1/x", { freshness: "hub", label: "X fetch", orElse: [] })).toEqual([1]);
	});

	it("does not swallow a network error", async () => {
		globalThis.fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		await expect(apiGet("/api/v1/x", { freshness: "hub", label: "X fetch", orElse: [] })).rejects.toThrow(
			"fetch failed",
		);
	});
});

describe("internalHeaders", () => {
	it("sends the key under the header the API's throttler reads", () => {
		expect(internalHeaders()).toEqual({ [INTERNAL_REQUEST_HEADER]: "k3y" });
		expect(internalHeaders()).toEqual({ "x-routess-internal": "k3y" });
	});

	it("sends nothing when no key is configured", () => {
		delete process.env.INTERNAL_KEY;
		expect(internalHeaders()).toEqual({});
		process.env.INTERNAL_KEY = "";
		expect(internalHeaders()).toEqual({});
	});

	it("is left off the request when no key is configured", async () => {
		delete process.env.INTERNAL_KEY;
		stubFetch(200, {});
		await apiGet("/api/v1/x", { freshness: "hub", label: "X fetch" });
		expect(calls[0].init.headers).toEqual({});
	});
});

describe("apiGetPage", () => {
	it("returns the items and X-Total-Count", async () => {
		stubFetch(200, [1, 2], { "x-total-count": "7" });
		expect(await apiGetPage<number[]>("/api/v1/x", { freshness: "sitemap", label: "Page" })).toEqual({
			items: [1, 2],
			total: 7,
		});
		expect(calls[0].init.next).toEqual({ revalidate: 3600 });
	});

	it("reports a missing X-Total-Count as null", async () => {
		stubFetch(200, []);
		expect((await apiGetPage("/api/v1/x", { freshness: "sitemap", label: "Page" })).total).toBeNull();
	});

	it("throws on any non-2xx", async () => {
		stubFetch(404);
		await expect(apiGetPage("/api/v1/x", { freshness: "sitemap", label: "Page" })).rejects.toThrow(
			"Page failed with 404",
		);
	});
});

// The route reads keep the tier and policy they had before lib/api.ts.
describe("route reads", () => {
	it("fetchPublicRoute: visibility tier, encoded ref, 404 is null, 5xx throws", async () => {
		stubFetch(404);
		expect(await fetchPublicRoute("a/b")).toBeNull();
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/routes/a%2Fb");
		expect(calls[0].init.next).toEqual({ revalidate: 60 });
		stubFetch(503);
		await expect(fetchPublicRoute(5)).rejects.toThrow("Route fetch failed with 503");
	});

	it("fetchExternalRoute: seed tier, 404 is null, 5xx throws", async () => {
		stubFetch(404);
		expect(await fetchExternalRoute(9)).toBeNull();
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/external-routes/9");
		expect(calls[0].init.next).toEqual({ revalidate: 3600 });
		stubFetch(500);
		await expect(fetchExternalRoute(9)).rejects.toThrow("External route fetch failed with 500");
	});
});

// Profiles and hubs keep the tier and policy they had before lib/api.ts,
// including the "[] on any non-2xx" fallbacks.
describe("profile and hub reads", () => {
	it("fetchPublicProfile: visibility tier, encoded handle, 404 is null, 5xx throws", async () => {
		stubFetch(404);
		expect(await fetchPublicProfile("a b")).toBeNull();
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/profiles/a%20b");
		expect(calls[0].init.next).toEqual({ revalidate: 60 });
		stubFetch(500);
		await expect(fetchPublicProfile("x")).rejects.toThrow("Profile fetch failed with 500");
	});

	it("fetchIndexableProfiles: sitemap tier, [] on a failed fetch", async () => {
		stubFetch(500);
		expect(await fetchIndexableProfiles()).toEqual([]);
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/profiles");
		expect(calls[0].init.next).toEqual({ revalidate: 3600 });
		expect(calls[0].init.headers).toEqual({ "x-routess-internal": "k3y" });
	});

	it("fetchHubs: hub tier, [] on a failed fetch", async () => {
		stubFetch(500);
		expect(await fetchHubs("cycle")).toEqual([]);
		expect(calls[0].url).toBe("https://api.routess.com/api/v1/places/hubs?activity=cycle");
		expect(calls[0].init.next).toEqual({ revalidate: 300 });
	});

	it("fetchHubRoutes: hub tier, indexable gate query, [] on a failed fetch", async () => {
		stubFetch(503);
		expect(await fetchHubRoutes("Gent", "cycle")).toEqual([]);
		expect(calls[0].url).toBe(
			"https://api.routess.com/api/v1/routes/public?gate=indexable&activity=cycle&placeCity=Gent&limit=100",
		);
		expect(calls[0].init.next).toEqual({ revalidate: 300 });
	});
});
