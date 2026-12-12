import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

// The /r/[slugId] page (app/r/[slugId]/page.tsx): which API it asks for a
// slugId, the canonical it settles on, the summary it writes and whether the
// page may be indexed. It lives here because the landing test script runs
// `bun test lib/`. next/headers and next/navigation only work inside a Next
// request, so the locale header and notFound/permanentRedirect are stubbed;
// the API is a stubbed fetch, as in api.test.ts.

let localeHeader: string | null = "en";
mock.module("next/headers", () => ({
	headers: async () => new Headers(localeHeader ? { "x-routess-locale": localeHeader } : {}),
}));

class NotFound extends Error {}
class Redirect extends Error {
	constructor(readonly to: string) {
		super(`redirect ${to}`);
	}
}
mock.module("next/navigation", () => ({
	notFound: () => {
		throw new NotFound("not found");
	},
	permanentRedirect: (to: string) => {
		throw new Redirect(to);
	},
}));

const { default: PublicRoutePage, generateMetadata } = await import("@/app/r/[slugId]/page");

const TOKEN = "0123456789abcdef0123456789abcdef";
const realFetch = globalThis.fetch;
let fetched: string[] = [];

function stubApi(routes: Record<string, { status?: number; body?: unknown }>) {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input);
		fetched.push(url);
		const path = new URL(url).pathname;
		const hit = routes[path];
		if (!hit) return new Response("{}", { status: 404 });
		return new Response(JSON.stringify(hit.body ?? {}), { status: hit.status ?? 200 });
	}) as typeof fetch;
}

// A public user Route that passes the quality gate (>= 1 km, tags).
function userRoute(extra: Record<string, unknown> = {}) {
	return {
		id: 42,
		name: "Scheldt loop",
		visibility: "public",
		activity: "cycle",
		tags: ["gravel"],
		distance: 12_000,
		duration: 2400,
		elevationGain: 40,
		waypoints: [],
		geometry: [],
		updatedAt: "2026-11-02T09:00:00Z",
		user: { name: "Jane", handle: "jane" },
		...extra,
	};
}

function externalRoute(extra: Record<string, unknown> = {}) {
	return {
		id: 9,
		slugId: "forest-walk-x9",
		name: "Forest walk",
		activity: "walk",
		tags: ["forest"],
		distance: 5_500,
		elevationGain: null,
		geometry: [],
		source: { key: "osm", name: "OpenStreetMap", attribution: "© OpenStreetMap contributors" },
		...extra,
	};
}

const params = (slugId: string) => ({ params: Promise.resolve({ slugId }) });

beforeEach(() => {
	fetched = [];
	localeHeader = "en";
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("generateMetadata: which API a slugId reads", () => {
	it("a '{slug}-{id}' slug reads the Route by id", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute() } });

		await generateMetadata(params("scheldt-loop-42"));

		expect(fetched.map((u) => new URL(u).pathname)).toEqual(["/api/v1/routes/42"]);
	});

	it("a '{slug}-{32 hex}' slug reads the Route by share token", async () => {
		stubApi({ [`/api/v1/routes/${TOKEN}`]: { body: userRoute({ visibility: "unlisted", shareToken: TOKEN }) } });

		await generateMetadata(params(`scheldt-loop-${TOKEN}`));

		expect(fetched.map((u) => new URL(u).pathname)).toEqual([`/api/v1/routes/${TOKEN}`]);
	});

	it("a '{slug}-x{id}' slug reads the ExternalRoute", async () => {
		stubApi({ "/api/v1/external-routes/9": { body: externalRoute() } });

		await generateMetadata(params("forest-walk-x9"));

		expect(fetched.map((u) => new URL(u).pathname)).toEqual(["/api/v1/external-routes/9"]);
	});

	it("an unparseable slug answers {} without asking the API", async () => {
		stubApi({});

		expect(await generateMetadata(params("no-id-here"))).toEqual({});
		expect(fetched).toEqual([]);
	});

	it("a Route the API 404s answers {}", async () => {
		stubApi({});

		expect(await generateMetadata(params("gone-404"))).toEqual({});
	});

	it("a private Route answers {} even if the API served one", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ visibility: "private" }) } });

		expect(await generateMetadata(params("scheldt-loop-42"))).toEqual({});
	});

	it("an unlisted Route served without its share token answers {}", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ visibility: "unlisted" }) } });

		expect(await generateMetadata(params("scheldt-loop-42"))).toEqual({});
	});

	it("a 5xx from the API throws rather than answering a page", async () => {
		stubApi({ "/api/v1/routes/42": { status: 503 } });

		await expect(generateMetadata(params("scheldt-loop-42"))).rejects.toThrow();
	});
});

describe("generateMetadata: canonical, indexability and the summary", () => {
	it("a public Route: canonical id slug on the request's host, og image, large twitter card", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute() } });

		// A stale slug still resolves; the canonical carries today's name.
		const metadata = await generateMetadata(params("old-name-42"));

		expect(metadata).toEqual({
			title: "Scheldt loop",
			description:
				"A 12.00 km cycling route with 40 m of climbing. View it, edit it, and export the GPX free with routess.",
			alternates: {
				canonical: "https://routess.com/r/scheldt-loop-42",
				languages: {
					"nl-BE": "https://routess.be/r/scheldt-loop-42",
					en: "https://routess.com/r/scheldt-loop-42",
					"x-default": "https://routess.com/r/scheldt-loop-42",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/r/scheldt-loop-42",
				siteName: "routess",
				title: "Scheldt loop",
				description:
					"A 12.00 km cycling route with 40 m of climbing. View it, edit it, and export the GPX free with routess.",
				images: [{ url: "https://routess.com/r/scheldt-loop-42/og.png", width: 1200, height: 630 }],
			},
			twitter: {
				card: "summary_large_image",
				title: "Scheldt loop",
				description:
					"A 12.00 km cycling route with 40 m of climbing. View it, edit it, and export the GPX free with routess.",
			},
		});
	});

	it("the nl host gets the Dutch summary and the routess.be canonical", async () => {
		localeHeader = "nl";
		stubApi({ "/api/v1/routes/42": { body: userRoute({ activity: undefined }) } });

		const metadata = await generateMetadata(params("scheldt-loop-42"));

		expect(metadata.alternates?.canonical).toBe("https://routess.be/r/scheldt-loop-42");
		expect(metadata.description).toBe(
			"Een route van 12.00 km met 40 hoogtemeters. Bekijk, bewerk en exporteer de GPX gratis met routess.",
		);
	});

	it("a public Route below the quality gate is noindex", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ tags: [], description: undefined }) } });

		const metadata = await generateMetadata(params("scheldt-loop-42"));

		expect(metadata.robots).toEqual({ index: false, follow: false });
	});

	it("a public Route that passes the gate carries no robots tag", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute() } });

		expect((await generateMetadata(params("scheldt-loop-42"))).robots).toBeUndefined();
	});

	it("an unlisted Route keeps its token slug as canonical and is always noindex", async () => {
		stubApi({ [`/api/v1/routes/${TOKEN}`]: { body: userRoute({ visibility: "unlisted", shareToken: TOKEN }) } });

		const metadata = await generateMetadata(params(`scheldt-loop-${TOKEN}`));

		expect(metadata.alternates?.canonical).toBe(`https://routess.com/r/scheldt-loop-${TOKEN}`);
		expect(metadata.robots).toEqual({ index: false, follow: false });
	});

	it("an ExternalRoute takes the API's slugId as canonical and the quality gate decides indexability", async () => {
		stubApi({ "/api/v1/external-routes/9": { body: externalRoute() } });

		const metadata = await generateMetadata(params("renamed-x9"));

		expect(metadata.alternates?.canonical).toBe("https://routess.com/r/forest-walk-x9");
		expect(metadata.robots).toBeUndefined();
	});

	it("an ExternalRoute below the gate is noindex", async () => {
		stubApi({ "/api/v1/external-routes/9": { body: externalRoute({ distance: 400 }) } });

		expect((await generateMetadata(params("forest-walk-x9"))).robots).toEqual({ index: false, follow: false });
	});

	it("an unknown elevation gain drops the climbing clause instead of saying 0 m", async () => {
		stubApi({ "/api/v1/external-routes/9": { body: externalRoute() } });

		expect((await generateMetadata(params("forest-walk-x9"))).description).toBe(
			"A 5.50 km walking route. View it, edit it, and export the GPX free with routess.",
		);
	});

	it("a known 0 m elevation gain is still said", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ elevationGain: 0 }) } });

		expect((await generateMetadata(params("scheldt-loop-42"))).description).toContain("with 0 m of climbing");
	});

	it("rounds the elevation gain", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ elevationGain: 40.6 }) } });

		expect((await generateMetadata(params("scheldt-loop-42"))).description).toContain("with 41 m of climbing");
	});

	it("a description wins over the template, trimmed", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ description: "  River loop with two ferries.  " }) } });

		expect((await generateMetadata(params("scheldt-loop-42"))).description).toBe("River loop with two ferries.");
	});

	it("a whitespace-only description falls back to the template", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ description: "   " }) } });

		expect((await generateMetadata(params("scheldt-loop-42"))).description).toStartWith("A 12.00 km cycling route");
	});

	it("an unknown distance is summarised as 0 m (today's behaviour)", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute({ distance: undefined }) } });

		expect((await generateMetadata(params("scheldt-loop-42"))).description).toStartWith("A 0 m cycling route");
	});
});

describe("PublicRoutePage: 404 and the canonical redirect", () => {
	it("404s an unparseable slug", async () => {
		stubApi({});

		await expect(PublicRoutePage(params("no-id-here"))).rejects.toBeInstanceOf(NotFound);
	});

	it("404s a Route the API does not serve", async () => {
		stubApi({});

		await expect(PublicRoutePage(params("gone-404"))).rejects.toBeInstanceOf(NotFound);
	});

	it("permanently redirects a stale slug to the canonical one", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute() } });

		const error = await PublicRoutePage(params("old-name-42")).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(Redirect);
		expect((error as Redirect).to).toBe("/r/scheldt-loop-42");
	});

	it("redirects a stale ExternalRoute slug to the API's slugId", async () => {
		stubApi({ "/api/v1/external-routes/9": { body: externalRoute() } });

		const error = await PublicRoutePage(params("renamed-x9")).catch((e: unknown) => e);

		expect((error as Redirect).to).toBe("/r/forest-walk-x9");
	});

	it("renders the canonical slug without redirecting", async () => {
		stubApi({ "/api/v1/routes/42": { body: userRoute() } });

		expect(await PublicRoutePage(params("scheldt-loop-42"))).toBeTruthy();
	});
});
