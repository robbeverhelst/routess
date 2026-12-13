import { describe, expect, it } from "bun:test";

import type { PublicRouteSummaryDto } from "../../../src/routes/dto/public-route-summary.dto";
import { mergeSummariesDesc } from "../../../src/routes/routes.service";

// Bulk-seeded ExternalRoutes share one updatedAt. The sitemap pages through
// /routes/public with growing windows; if equal keys could come back in any
// order, two pages overlapped and some routes never reached the sitemap
// (routess.be, Search Console "Excluded by noindex"/missing pages, 10 Dec 2026).
const at = "2026-06-15T04:33:22.981Z";
const user = (id: number, updatedAt = at) =>
	({ id, name: `u${id}`, slugId: `route-${id}`, updatedAt }) as PublicRouteSummaryDto;
const ext = (id: number, updatedAt = at) =>
	({ id, name: `x${id}`, slugId: `route-x${id}`, updatedAt }) as PublicRouteSummaryDto;
const key = (s: PublicRouteSummaryDto) => Date.parse(s.updatedAt ?? "");
const ids = (list: PublicRouteSummaryDto[]) => list.map((s) => s.slugId);

describe("mergeSummariesDesc", () => {
	it("orders equal timestamps the same way whatever order the inputs arrive in", () => {
		const a = [user(3), user(9), user(5)];
		const b = [ext(7), ext(2), ext(11)];
		const one = ids(mergeSummariesDesc(a, b, key));
		const two = ids(mergeSummariesDesc([...a].reverse(), [...b].reverse(), key));
		expect(one).toEqual(two);
		expect(one).toEqual(["route-9", "route-5", "route-3", "route-x11", "route-x7", "route-x2"]);
	});

	it("still puts the newest first", () => {
		const merged = mergeSummariesDesc([user(1, "2026-01-01T00:00:00Z")], [ext(1, "2026-02-01T00:00:00Z")], key);
		expect(ids(merged)).toEqual(["route-x1", "route-1"]);
	});

	it("pages of a growing window never overlap and cover everything", () => {
		const a = Array.from({ length: 30 }, (_, i) => user(i + 1));
		const b = Array.from({ length: 30 }, (_, i) => ext(i + 1));
		const seen: string[] = [];
		for (let offset = 0; offset < 60; offset += 7) {
			// each call gets its window in a different arrival order, like an unordered SQL tie
			const shuffle = <T>(xs: T[]) => (offset % 2 ? [...xs].reverse() : xs);
			seen.push(...ids(mergeSummariesDesc(shuffle(a), shuffle(b), key).slice(offset, offset + 7)));
		}
		expect(new Set(seen).size).toBe(60);
		expect(seen.length).toBe(60);
	});
});
