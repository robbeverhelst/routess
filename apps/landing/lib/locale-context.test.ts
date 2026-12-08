import { describe, expect, it } from "bun:test";

import { NextRequest } from "next/server";

import { config, proxy } from "../proxy";
import { LOCALE_HEADER, localeFromHost, sisterLocale } from "./i18n";
import { contextFor, localeFromHeaders } from "./locale-context";

const HOSTS = ["routess.com", "routess.be", "ROUTESS.BE", "routess.be:3002", "localhost:3002", "example.com"];

// What a page or route handler sees after the proxy ran for `host`.
function forwardedHeaders(host: string, path: string): Headers {
	const response = proxy(new NextRequest(`http://${host}${path}`, { headers: { host } }));
	const forwarded = response.headers.get(`x-middleware-request-${LOCALE_HEADER}`);
	return new Headers(forwarded ? { [LOCALE_HEADER]: forwarded } : {});
}

describe("localeContext", () => {
	it("a route handler and a page on the same host resolve the same locale", () => {
		for (const host of HOSTS) {
			const page = localeFromHeaders(forwardedHeaders(host, "/developers"));
			const handler = localeFromHeaders(forwardedHeaders(host, "/sitemaps/routes.xml"));
			expect(page).toBe(localeFromHost(host));
			expect(handler).toBe(page);
		}
	});

	it("the proxy runs for every route handler path", () => {
		const matcher = new RegExp(`^${config.matcher[0]}$`);
		for (const path of [
			"/robots.txt",
			"/sitemap.xml",
			"/sitemaps/pages.xml",
			"/sitemaps/routes.xml",
			"/sitemaps/profiles.xml",
			"/sitemaps/hubs.xml",
		]) {
			expect(matcher.test(path)).toBe(true);
		}
	});

	it("ignores a missing or unknown header", () => {
		expect(localeFromHeaders(new Headers())).toBe("en");
		expect(localeFromHeaders(new Headers({ [LOCALE_HEADER]: "fr" }))).toBe("en");
	});

	it("pairs each locale with its sister host", () => {
		expect(contextFor("en")).toEqual({
			locale: "en",
			sister: "nl",
			selfBase: "https://routess.com",
			sisterBase: "https://routess.be",
		});
		expect(contextFor("nl")).toEqual({
			locale: "nl",
			sister: "en",
			selfBase: "https://routess.be",
			sisterBase: "https://routess.com",
		});
		expect(sisterLocale(sisterLocale("nl"))).toBe("nl");
	});

	it("no page or handler re-derives the locale or the sister on its own", async () => {
		const offenders: string[] = [];
		const glob = new Bun.Glob("app/**/*.{ts,tsx}");
		for await (const file of glob.scan({ cwd: `${import.meta.dir}/..` })) {
			const source = await Bun.file(`${import.meta.dir}/../${file}`).text();
			if (/localeFromHost\(|=== "en" \? "nl" : "en"/.test(source)) offenders.push(file);
		}
		expect(offenders).toEqual([]);
	});
});
