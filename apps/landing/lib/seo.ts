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
