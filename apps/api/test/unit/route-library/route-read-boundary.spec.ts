import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// Architecture test: the "route" table is queried by the routes module (writes,
// single-Route access, the public listing) and the Route read model in
// route-library. Every other module asks the read model. A grep over
// apps/api/src, the way scripts/bun-native-check.ts guards dependencies.
//
// The sites below predate the read model. Each count is exact, so a new query
// fails the test and a migrated one asks for its entry to shrink. Add to this
// list only with a reason a reviewer would accept.
//
// A grep sees literal table names only: admin's timeseries("route") and the
// hard-delete loop over table names in users.service pass the name as a value
// and are not counted. Both sit in files that are on the list anyway.

const SRC = join(import.meta.dir, "../../../src");

const ALLOWED_DIRS = ["routes/", "route-library/", "entities/", "migrations/"];

const PATTERNS: RegExp[] = [
	// A repository for the Route entity.
	/InjectRepository\(Route\)/g,
	// An EntityManager call on the Route entity: em.count(Route, …), em.find(Route, …).
	/\.\w+\(Route\b/g,
	// Raw SQL on the table.
	/\b(?:from|join|update|into)\s+"route"/gi,
];

const REMAINING: Record<string, { count: number; reason: string }> = {
	"admin/admin.service.ts": {
		count: 10,
		reason:
			"admin moderation (route list, detail, soft delete) and platform-wide analytics over every Route; the account restore/soft-delete cascades belong to the Account lifecycle Module (deepening report, next-seven #5)",
	},
	"auth/auth.service.ts": { count: 1, reason: "revive-on-login Route restore cascade; Account lifecycle (#5)" },
	"users/users.service.ts": {
		count: 2,
		reason: "self-delete and cancel-deletion Route cascades; Account lifecycle (#5)",
	},
	"collections/collections.service.ts": {
		count: 1,
		reason: "single-Route access for Collection membership; RouteAccess (deepening report #1)",
	},
	"social/social.service.ts": { count: 1, reason: "single-Route access for RouteShare; RouteAccess (#1)" },
	"places/places.service.ts": { count: 2, reason: "derived Place write-back for one Route and its backfill" },
	"places/regional-hubs.service.ts": { count: 1, reason: "Indexable candidates per Place; read model slice 3" },
	"profiles/profiles.service.ts": { count: 1, reason: "public Routes and Indexable candidates; read model slices 2-3" },
	"routing/cues.service.ts": { count: 1, reason: "loads one Route by id for its navigation cues" },
	"telemetry/metrics.service.ts": { count: 1, reason: "startup counters for the business metrics" },
	"users/data-export.service.ts": { count: 1, reason: "the owner's whole library for export; read model slice 4" },
};

async function routeQueriesByFile(): Promise<Record<string, number>> {
	const found: Record<string, number> = {};
	for await (const file of new Bun.Glob("**/*.ts").scan(SRC)) {
		if (file.endsWith(".spec.ts") || ALLOWED_DIRS.some((dir) => file.startsWith(dir))) continue;
		const text = await Bun.file(join(SRC, file)).text();
		const count = PATTERNS.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);
		if (count > 0) found[file] = count;
	}
	return found;
}

describe("Route read boundary", () => {
	it("only routes/ and route-library/ query the route table, apart from the listed sites", async () => {
		const expected = Object.fromEntries(Object.entries(REMAINING).map(([file, { count }]) => [file, count]));
		expect(await routeQueriesByFile()).toEqual(expected);
	});

	it("catches each kind of query it guards against", () => {
		const hits = (text: string) => PATTERNS.reduce((sum, p) => sum + (text.match(p)?.length ?? 0), 0);
		expect(hits("@InjectRepository(Route) private readonly r")).toBe(1);
		expect(hits("await this.em.count(Route, { user: id })")).toBe(1);
		expect(hits(`select count(*) from "route" r join "route" s`)).toBe(2);
		expect(hits(`update "route" set "deleted_at" = null`)).toBe(1);
		expect(hits(`this.em.count(RouteShare, {})`)).toBe(0);
	});
});
