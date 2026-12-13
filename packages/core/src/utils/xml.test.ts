import { describe, expect, it } from "bun:test";

import { escapeXml, unescapeXml } from "./xml";

describe("escapeXml", () => {
	it("escapes the five predefined entities, ampersand first", () => {
		expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe("a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;");
		expect(escapeXml("&lt;")).toBe("&amp;lt;");
	});
});

describe("unescapeXml", () => {
	it("decodes what escapeXml encodes", () => {
		const text = `Route "Côte" <loop> & 'more' &lt;already&gt;`;
		expect(unescapeXml(escapeXml(text))).toBe(text);
	});

	it("decodes &amp; last, so a double-escaped entity stays text", () => {
		expect(unescapeXml("&amp;lt;")).toBe("&lt;");
	});
});
