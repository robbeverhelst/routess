import type { Metadata } from "next";

import { DEFAULT_LOCALE, HTML_LANG, type Locale, sisterLocale } from "@/lib/i18n";
import { localeBase } from "@/lib/locale-context";

// The public-page SEO rules of ADR 0017 and ADR 0025, applied in one place
// (docs/agents/seo.md). Every page head and every sitemap entry gets its
// hreflang cluster from here, so the two can never disagree.

/** A public page's path on each host: `{ en: "/cycling-routes/gent", nl: "/fietsroutes/gent" }`. */
export type PathByLocale = Record<Locale, string>;

export interface Alternates {
	/** Self-referencing, on the current host; never cross-locale. */
	canonical: string;
	/** hreflang → absolute URL: the current host, its sister, then `x-default` on routess.com. */
	languages: Record<string, string>;
}

export function alternatesFor(locale: Locale, pathByLocale: PathByLocale): Alternates {
	const sister = sisterLocale(locale);
	const canonical = `${localeBase(locale)}${pathByLocale[locale]}`;
	return {
		canonical,
		languages: {
			[HTML_LANG[locale]]: canonical,
			[HTML_LANG[sister]]: `${localeBase(sister)}${pathByLocale[sister]}`,
			"x-default": `${localeBase(DEFAULT_LOCALE)}${pathByLocale[DEFAULT_LOCALE]}`,
		},
	};
}

/** The same path on both hosts (static pages, /r/, /u/). */
export function samePath(path: string): PathByLocale {
	return { en: path, nl: path };
}

export interface PublicPage {
	pathByLocale: PathByLocale;
	title: string;
	description: string;
	/** false renders the page with robots noindex,nofollow (CONTEXT.md "Indexable"). Default true. */
	indexable?: boolean;
	type?: "website" | "article" | "profile";
	/** OG image on the self host, e.g. the route page's first-party `/r/{slugId}/og.png`. */
	image?: { path: string; width: number; height: number };
	/** Omitted: the page ships no twitter tags. */
	twitterCard?: "summary" | "summary_large_image";
	/** Page-specific OpenGraph fields (og:locale, article dates). */
	openGraph?: Record<string, string>;
}

/** A public page's head on `locale`'s host: canonical, hreflang cluster, robots, OpenGraph, Twitter. */
export function localizedPage(locale: Locale, page: PublicPage): Metadata {
	const alternates = alternatesFor(locale, page.pathByLocale);
	const { title, description } = page;
	return {
		title,
		description,
		...(page.indexable === false ? { robots: { index: false, follow: false } } : {}),
		alternates,
		openGraph: {
			type: page.type ?? "website",
			...page.openGraph,
			url: alternates.canonical,
			siteName: "routess",
			title,
			description,
			...(page.image
				? {
						images: [
							{
								url: `${localeBase(locale)}${page.image.path}`,
								width: page.image.width,
								height: page.image.height,
							},
						],
					}
				: {}),
		} as Metadata["openGraph"],
		...(page.twitterCard ? { twitter: { card: page.twitterCard, title, description } } : {}),
	};
}

/** og:locale form of a locale's hreflang: `en`, `nl_BE`. */
export function ogLocale(locale: Locale): string {
	return HTML_LANG[locale].replace("-", "_");
}

/**
 * schema.org BreadcrumbList for a public page: the `routess` home crumb, then
 * `trail` in order, every item an absolute URL on `locale`'s host. Returned
 * without `@context` so it can sit in a `@graph` or be wrapped by the caller.
 */
export function breadcrumbJsonLd(locale: Locale, trail: ReadonlyArray<{ name: string; path: string }>) {
	const base = localeBase(locale);
	return {
		"@type": "BreadcrumbList",
		itemListElement: [{ name: "routess", path: "/" }, ...trail].map((crumb, i) => ({
			"@type": "ListItem",
			position: i + 1,
			name: crumb.name,
			item: `${base}${crumb.path}`,
		})),
	};
}
