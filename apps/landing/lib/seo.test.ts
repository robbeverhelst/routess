import { describe, expect, it } from "bun:test";

import { LOCALES } from "./i18n";
import { alternatesFor, samePath } from "./seo";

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
