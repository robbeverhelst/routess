import { headers } from "next/headers";

import { DEFAULT_LOCALE, type Locale, LOCALE_HEADER, LOCALES, SELF_HOST, sisterLocale } from "@/lib/i18n";

// One answer to "which host am I on, and which is its sister" (ADR 0017).
// The proxy derives the locale from the Host header once and forwards it as
// x-routess-locale; pages and route handlers both read that header, so a page
// and a sitemap on the same host can never disagree about the locale.
export interface LocaleContext {
	locale: Locale;
	sister: Locale;
	/** `https://{self host}`, no trailing slash. */
	selfBase: string;
	/** `https://{sister host}`, no trailing slash. */
	sisterBase: string;
}

export function localeBase(locale: Locale): string {
	return `https://${SELF_HOST[locale]}`;
}

export function contextFor(locale: Locale): LocaleContext {
	const sister = sisterLocale(locale);
	return { locale, sister, selfBase: localeBase(locale), sisterBase: localeBase(sister) };
}

/** Reads the locale the proxy forwarded; anything else falls back to the default. */
export function localeFromHeaders(h: { get(name: string): string | null }): Locale {
	const fromHeader = h.get(LOCALE_HEADER);
	if (fromHeader && (LOCALES as readonly string[]).includes(fromHeader)) {
		return fromHeader as Locale;
	}
	return DEFAULT_LOCALE;
}

/** The request's LocaleContext. Pages and route handlers both call this. */
export async function localeContext(): Promise<LocaleContext> {
	return contextFor(localeFromHeaders(await headers()));
}
