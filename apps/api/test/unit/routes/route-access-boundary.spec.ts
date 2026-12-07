import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// Architecture guard (deepening report 2026-12, opportunity 1): the Route
// visibility read rules live in RouteAccess. A string comparison against a
// RouteVisibility literal anywhere else is a hand-pasted copy of the rule
// waiting to drift, so new ones fail here. The same idea as
// scripts/bun-native-check.ts, applied to an access rule.

const SRC = join(import.meta.dir, "../../../src");

// `visibility === "public"`, `visibility !== "private"`, `visibility: "public"`,
// `visibility: { $ne: "private" }`, and the raw-SQL `"visibility" = 'public'`.
const VISIBILITY_LITERAL =
	/visibility"?\s*(?:===|!==|==|!=|=|:)\s*(?:\{\s*\$ne:\s*)?["'](?:private|public|unlisted)["']/g;

// Where the rule may be spelled out.
const OWNERS = ["routes/route-access.ts", "routes/route.mapper.ts"];
const OWNER_DIRS = ["entities/", "migrations/"];

// Literal comparisons that are not a read rule, each with its reason and the
// exact number of occurrences, so a new one in the same file still fails.
const NOT_A_READ_RULE: Record<string, { count: number; reason: string }> = {
	"routes/route-writer.ts": { count: 2, reason: "write side (ADR 0011): publishedAt stamping, copies start private" },
	"routes/routes.controller.ts": {
		count: 3,
		reason: "PAT confirmation prompt for a request body going public; GPX X-Robots-Tag",
	},
	"collections/collections.controller.ts": {
		count: 1,
		reason: "PAT confirmation prompt for a request body going public",
	},
};

// Copies the migration has not reached yet; each slice shrinks this list.
const PENDING: Record<string, { count: number; reason: string }> = {
	"routes/routes.service.ts": { count: 3, reason: "public-only listings and update's publishedAt stamp (slice 4)" },
	"social/social.service.ts": { count: 4, reason: "feed and inbox predicates (slice 4)" },
	"profiles/profiles.service.ts": { count: 4, reason: "public-only predicates and raw SQL (slice 4)" },
	"places/regional-hubs.service.ts": { count: 2, reason: "public-only predicate (slice 4)" },
	"collections/collections.service.ts": { count: 3, reason: "member filter and Collection visibility (slice 5)" },
};

async function literalCounts(): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: SRC })) {
		if (file.endsWith(".spec.ts") || file.endsWith(".test.ts")) continue;
		if (OWNERS.includes(file) || OWNER_DIRS.some((dir) => file.startsWith(dir))) continue;
		const hits = (await Bun.file(join(SRC, file)).text()).match(VISIBILITY_LITERAL)?.length ?? 0;
		if (hits > 0) counts.set(file, hits);
	}
	return counts;
}

describe("Route visibility rules live in RouteAccess", () => {
	it("no module outside RouteAccess compares visibility against a literal", async () => {
		const counts = await literalCounts();
		const allowed = { ...NOT_A_READ_RULE, ...PENDING };
		const unexpected = [...counts].filter(([file, n]) => allowed[file]?.count !== n);
		const stale = Object.entries(allowed).filter(([file, { count }]) => (counts.get(file) ?? 0) !== count);
		// A stale entry means a copy was removed: lower or drop it here.
		expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] });
	});
});
