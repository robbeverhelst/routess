import { describe, expect, it } from "bun:test";

import { LOCALES } from "./i18n";
import { alternatesFor, breadcrumbJsonLd, localizedPage, type PublicPage, samePath } from "./seo";

const HUB = { en: "/cycling-routes/gent", nl: "/fietsroutes/gent" };

describe("alternatesFor", () => {
	it("puts the canonical on the self host, never cross-locale", () => {
		expect(alternatesFor("en", HUB).canonical).toBe("https://routess.com/cycling-routes/gent");
		expect(alternatesFor("nl", HUB).canonical).toBe("https://routess.be/fietsroutes/gent");
	});

	it("lists self, sister and x-default on routess.com, in that order", () => {
		expect(Object.entries(alternatesFor("nl", HUB).languages)).toEqual([
			["nl-BE", "https://routess.be/fietsroutes/gent"],
			["en", "https://routess.com/cycling-routes/gent"],
			["x-default", "https://routess.com/cycling-routes/gent"],
		]);
		expect(Object.entries(alternatesFor("en", samePath("/r/leie-42")).languages)).toEqual([
			["en", "https://routess.com/r/leie-42"],
			["nl-BE", "https://routess.be/r/leie-42"],
			["x-default", "https://routess.com/r/leie-42"],
		]);
	});

	it("is the same cluster from either host", () => {
		const [a, b] = LOCALES.map((locale) => alternatesFor(locale, HUB).languages);
		expect(Object.entries(a ?? {}).sort()).toEqual(Object.entries(b ?? {}).sort());
	});
});

// Snapshot of every page type's generateMetadata output on main (both hosts),
// taken before the heads moved onto localizedPage. Titles and descriptions
// are placeholders: the copy lives in the dictionaries, the rules live here.
const T = "T";
const D = "D";
const FIXTURE: Record<string, [PublicPage, unknown]> = {
	"layout:en": [
		{
			pathByLocale: samePath("/"),
			title: T,
			description: D,
			twitterCard: "summary_large_image",
			openGraph: { locale: "en", alternateLocale: "nl_BE" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/",
				languages: { en: "https://routess.com/", "nl-BE": "https://routess.be/", "x-default": "https://routess.com/" },
			},
			openGraph: {
				type: "website",
				locale: "en",
				alternateLocale: "nl_BE",
				url: "https://routess.com/",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"developers:en": [
		{
			pathByLocale: samePath("/developers"),
			title: T,
			description: D,
			twitterCard: "summary_large_image",
			openGraph: { locale: "en" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/developers",
				languages: {
					en: "https://routess.com/developers",
					"nl-BE": "https://routess.be/developers",
					"x-default": "https://routess.com/developers",
				},
			},
			openGraph: {
				type: "website",
				locale: "en",
				url: "https://routess.com/developers",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"privacy:en": [
		{ pathByLocale: samePath("/privacy"), title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/privacy",
				languages: {
					en: "https://routess.com/privacy",
					"nl-BE": "https://routess.be/privacy",
					"x-default": "https://routess.com/privacy",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/privacy",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"terms:en": [
		{ pathByLocale: samePath("/terms"), title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/terms",
				languages: {
					en: "https://routess.com/terms",
					"nl-BE": "https://routess.be/terms",
					"x-default": "https://routess.com/terms",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/terms",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"section-compare:en": [
		{ pathByLocale: { en: "/compare", nl: "/vergelijk" }, title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/compare",
				languages: {
					en: "https://routess.com/compare",
					"nl-BE": "https://routess.be/vergelijk",
					"x-default": "https://routess.com/compare",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/compare",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"article-plan-cycling-route:en": [
		{
			pathByLocale: { en: "/guides/plan-a-cycling-route", nl: "/gids/fietsroute-plannen" },
			title: T,
			description: D,
			type: "article",
			openGraph: { publishedTime: "2026-06-05", modifiedTime: "2026-06-05" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/guides/plan-a-cycling-route",
				languages: {
					en: "https://routess.com/guides/plan-a-cycling-route",
					"nl-BE": "https://routess.be/gids/fietsroute-plannen",
					"x-default": "https://routess.com/guides/plan-a-cycling-route",
				},
			},
			openGraph: {
				type: "article",
				url: "https://routess.com/guides/plan-a-cycling-route",
				siteName: "routess",
				title: "T",
				description: "D",
				publishedTime: "2026-06-05",
				modifiedTime: "2026-06-05",
			},
		},
	],
	"hub:en": [
		{
			pathByLocale: { en: "/cycling-routes/gent", nl: "/fietsroutes/gent" },
			title: T,
			description: D,
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/cycling-routes/gent",
				languages: {
					en: "https://routess.com/cycling-routes/gent",
					"nl-BE": "https://routess.be/fietsroutes/gent",
					"x-default": "https://routess.com/cycling-routes/gent",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/cycling-routes/gent",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
	"route-public:en": [
		{
			pathByLocale: samePath("/r/leie-loop-more-42"),
			title: T,
			description: D,
			indexable: true,
			image: { path: "/r/leie-loop-more-42/og.png", width: 1200, height: 630 },
			twitterCard: "summary_large_image",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/r/leie-loop-more-42",
				languages: {
					en: "https://routess.com/r/leie-loop-more-42",
					"nl-BE": "https://routess.be/r/leie-loop-more-42",
					"x-default": "https://routess.com/r/leie-loop-more-42",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/r/leie-loop-more-42",
				siteName: "routess",
				title: "T",
				description: "D",
				images: [{ url: "https://routess.com/r/leie-loop-more-42/og.png", width: 1200, height: 630 }],
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"route-thin:en": [
		{
			pathByLocale: samePath("/r/x-7"),
			title: T,
			description: D,
			indexable: false,
			image: { path: "/r/x-7/og.png", width: 1200, height: 630 },
			twitterCard: "summary_large_image",
		},
		{
			title: "T",
			description: "D",
			robots: { index: false, follow: false },
			alternates: {
				canonical: "https://routess.com/r/x-7",
				languages: {
					en: "https://routess.com/r/x-7",
					"nl-BE": "https://routess.be/r/x-7",
					"x-default": "https://routess.com/r/x-7",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.com/r/x-7",
				siteName: "routess",
				title: "T",
				description: "D",
				images: [{ url: "https://routess.com/r/x-7/og.png", width: 1200, height: 630 }],
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"profile-indexable:en": [
		{
			pathByLocale: samePath("/u/ann"),
			title: T,
			description: D,
			indexable: true,
			type: "profile",
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.com/u/ann",
				languages: {
					en: "https://routess.com/u/ann",
					"nl-BE": "https://routess.be/u/ann",
					"x-default": "https://routess.com/u/ann",
				},
			},
			openGraph: {
				type: "profile",
				url: "https://routess.com/u/ann",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
	"profile-thin:en": [
		{
			pathByLocale: samePath("/u/bob"),
			title: T,
			description: D,
			indexable: false,
			type: "profile",
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			robots: { index: false, follow: false },
			alternates: {
				canonical: "https://routess.com/u/bob",
				languages: {
					en: "https://routess.com/u/bob",
					"nl-BE": "https://routess.be/u/bob",
					"x-default": "https://routess.com/u/bob",
				},
			},
			openGraph: {
				type: "profile",
				url: "https://routess.com/u/bob",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
	"layout:nl": [
		{
			pathByLocale: samePath("/"),
			title: T,
			description: D,
			twitterCard: "summary_large_image",
			openGraph: { locale: "nl_BE", alternateLocale: "en" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/",
				languages: { "nl-BE": "https://routess.be/", en: "https://routess.com/", "x-default": "https://routess.com/" },
			},
			openGraph: {
				type: "website",
				locale: "nl_BE",
				alternateLocale: "en",
				url: "https://routess.be/",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"developers:nl": [
		{
			pathByLocale: samePath("/developers"),
			title: T,
			description: D,
			twitterCard: "summary_large_image",
			openGraph: { locale: "nl_BE" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/developers",
				languages: {
					"nl-BE": "https://routess.be/developers",
					en: "https://routess.com/developers",
					"x-default": "https://routess.com/developers",
				},
			},
			openGraph: {
				type: "website",
				locale: "nl_BE",
				url: "https://routess.be/developers",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"privacy:nl": [
		{ pathByLocale: samePath("/privacy"), title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/privacy",
				languages: {
					"nl-BE": "https://routess.be/privacy",
					en: "https://routess.com/privacy",
					"x-default": "https://routess.com/privacy",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/privacy",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"terms:nl": [
		{ pathByLocale: samePath("/terms"), title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/terms",
				languages: {
					"nl-BE": "https://routess.be/terms",
					en: "https://routess.com/terms",
					"x-default": "https://routess.com/terms",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/terms",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"section-compare:nl": [
		{ pathByLocale: { en: "/compare", nl: "/vergelijk" }, title: T, description: D },
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/vergelijk",
				languages: {
					"nl-BE": "https://routess.be/vergelijk",
					en: "https://routess.com/compare",
					"x-default": "https://routess.com/compare",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/vergelijk",
				siteName: "routess",
				title: "T",
				description: "D",
			},
		},
	],
	"article-plan-cycling-route:nl": [
		{
			pathByLocale: { en: "/guides/plan-a-cycling-route", nl: "/gids/fietsroute-plannen" },
			title: T,
			description: D,
			type: "article",
			openGraph: { publishedTime: "2026-06-05", modifiedTime: "2026-06-05" },
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/gids/fietsroute-plannen",
				languages: {
					"nl-BE": "https://routess.be/gids/fietsroute-plannen",
					en: "https://routess.com/guides/plan-a-cycling-route",
					"x-default": "https://routess.com/guides/plan-a-cycling-route",
				},
			},
			openGraph: {
				type: "article",
				url: "https://routess.be/gids/fietsroute-plannen",
				siteName: "routess",
				title: "T",
				description: "D",
				publishedTime: "2026-06-05",
				modifiedTime: "2026-06-05",
			},
		},
	],
	"hub:nl": [
		{
			pathByLocale: { en: "/cycling-routes/gent", nl: "/fietsroutes/gent" },
			title: T,
			description: D,
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/fietsroutes/gent",
				languages: {
					"nl-BE": "https://routess.be/fietsroutes/gent",
					en: "https://routess.com/cycling-routes/gent",
					"x-default": "https://routess.com/cycling-routes/gent",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/fietsroutes/gent",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
	"route-public:nl": [
		{
			pathByLocale: samePath("/r/leie-loop-more-42"),
			title: T,
			description: D,
			indexable: true,
			image: { path: "/r/leie-loop-more-42/og.png", width: 1200, height: 630 },
			twitterCard: "summary_large_image",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/r/leie-loop-more-42",
				languages: {
					"nl-BE": "https://routess.be/r/leie-loop-more-42",
					en: "https://routess.com/r/leie-loop-more-42",
					"x-default": "https://routess.com/r/leie-loop-more-42",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/r/leie-loop-more-42",
				siteName: "routess",
				title: "T",
				description: "D",
				images: [{ url: "https://routess.be/r/leie-loop-more-42/og.png", width: 1200, height: 630 }],
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"route-thin:nl": [
		{
			pathByLocale: samePath("/r/x-7"),
			title: T,
			description: D,
			indexable: false,
			image: { path: "/r/x-7/og.png", width: 1200, height: 630 },
			twitterCard: "summary_large_image",
		},
		{
			title: "T",
			description: "D",
			robots: { index: false, follow: false },
			alternates: {
				canonical: "https://routess.be/r/x-7",
				languages: {
					"nl-BE": "https://routess.be/r/x-7",
					en: "https://routess.com/r/x-7",
					"x-default": "https://routess.com/r/x-7",
				},
			},
			openGraph: {
				type: "website",
				url: "https://routess.be/r/x-7",
				siteName: "routess",
				title: "T",
				description: "D",
				images: [{ url: "https://routess.be/r/x-7/og.png", width: 1200, height: 630 }],
			},
			twitter: { card: "summary_large_image", title: "T", description: "D" },
		},
	],
	"profile-indexable:nl": [
		{
			pathByLocale: samePath("/u/ann"),
			title: T,
			description: D,
			indexable: true,
			type: "profile",
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			alternates: {
				canonical: "https://routess.be/u/ann",
				languages: {
					"nl-BE": "https://routess.be/u/ann",
					en: "https://routess.com/u/ann",
					"x-default": "https://routess.com/u/ann",
				},
			},
			openGraph: {
				type: "profile",
				url: "https://routess.be/u/ann",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
	"profile-thin:nl": [
		{
			pathByLocale: samePath("/u/bob"),
			title: T,
			description: D,
			indexable: false,
			type: "profile",
			twitterCard: "summary",
		},
		{
			title: "T",
			description: "D",
			robots: { index: false, follow: false },
			alternates: {
				canonical: "https://routess.be/u/bob",
				languages: {
					"nl-BE": "https://routess.be/u/bob",
					en: "https://routess.com/u/bob",
					"x-default": "https://routess.com/u/bob",
				},
			},
			openGraph: {
				type: "profile",
				url: "https://routess.be/u/bob",
				siteName: "routess",
				title: "T",
				description: "D",
			},
			twitter: { card: "summary", title: "T", description: "D" },
		},
	],
};

describe("localizedPage", () => {
	for (const [name, [page, expected]] of Object.entries(FIXTURE)) {
		it(`${name} matches the pre-refactor head`, () => {
			const locale = name.endsWith(":nl") ? "nl" : "en";
			expect(JSON.parse(JSON.stringify(localizedPage(locale, page)))).toEqual(expected);
		});
	}

	it("puts the canonical on the self host and x-default on routess.com for every page", () => {
		for (const [name, [page]] of Object.entries(FIXTURE)) {
			const locale = name.endsWith(":nl") ? "nl" : "en";
			const { alternates } = localizedPage(locale, page);
			const host = locale === "nl" ? "https://routess.be/" : "https://routess.com/";
			expect(String(alternates?.canonical).startsWith(host)).toBe(true);
			expect(Object.keys(alternates?.languages ?? {}).sort()).toEqual(["en", "nl-BE", "x-default"]);
			expect(String(alternates?.languages?.["x-default" as "en"]).startsWith("https://routess.com/")).toBe(true);
		}
	});

	it("indexable: false yields noindex,nofollow and nothing else does", () => {
		const page = { pathByLocale: samePath("/u/bob"), title: T, description: D };
		expect(localizedPage("nl", { ...page, indexable: false }).robots).toEqual({ index: false, follow: false });
		expect(localizedPage("nl", page).robots).toBeUndefined();
		expect(localizedPage("nl", { ...page, indexable: true }).robots).toBeUndefined();
	});
});

describe("breadcrumbJsonLd", () => {
	it("starts at the home crumb and lists items in order with absolute self-host URLs", () => {
		expect(
			breadcrumbJsonLd("nl", [
				{ name: "Gidsen", path: "/gids" },
				{ name: "Fietsroute plannen", path: "/gids/fietsroute-plannen" },
			]),
		).toEqual({
			"@type": "BreadcrumbList",
			itemListElement: [
				{ "@type": "ListItem", position: 1, name: "routess", item: "https://routess.be/" },
				{ "@type": "ListItem", position: 2, name: "Gidsen", item: "https://routess.be/gids" },
				{
					"@type": "ListItem",
					position: 3,
					name: "Fietsroute plannen",
					item: "https://routess.be/gids/fietsroute-plannen",
				},
			],
		});
	});

	it("serializes exactly as the pre-refactor hub breadcrumb", () => {
		const hub = {
			"@context": "https://schema.org",
			...breadcrumbJsonLd("en", [{ name: "Cycling routes in Ghent", path: "/cycling-routes/gent" }]),
		};
		expect(JSON.stringify(hub)).toBe(
			'{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"routess","item":"https://routess.com/"},{"@type":"ListItem","position":2,"name":"Cycling routes in Ghent","item":"https://routess.com/cycling-routes/gent"}]}',
		);
	});
});

describe("JSON-LD script blocks", () => {
	it("only app/components/JsonLd.tsx writes an application/ld+json script", async () => {
		const offenders: string[] = [];
		for await (const file of new Bun.Glob("app/**/*.tsx").scan({ cwd: `${import.meta.dir}/..` })) {
			if (file.endsWith("components/JsonLd.tsx")) continue;
			const source = await Bun.file(`${import.meta.dir}/../${file}`).text();
			if (source.includes("application/ld+json")) offenders.push(file);
		}
		expect(offenders).toEqual([]);
	});
});
