import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// Architecture guard (deepening report 2026-12, next-seven #9): the
// RoutingEngine Adapter emits classified edges, so Valhalla's vocabulary
// (road classes, edge uses, raw surface labels, location types, shape-match
// modes) appears as a string literal only inside ValhallaEngine and its HTTP
// client. The Seam's consumers, in the API and in core's generation
// pipeline, speak SurfaceBucket, TrafficClass, serviceWay and passThrough.
// Comments may still name Valhalla concepts; only quoted literals count.

const REPO = join(import.meta.dir, "../../../../..");

const CONSUMERS = [
	"apps/api/src/routing/**/*.ts",
	"apps/api/src/generation/**/*.ts",
	"apps/api/src/routes/surface-composition.service.ts",
	"packages/core/src/generation/**/*.ts",
];

const ADAPTER = new Set(["apps/api/src/routing/valhalla-engine.ts", "apps/api/src/routing/valhalla-http.ts"]);

const VALHALLA_LITERALS = [
	// road_class
	"motorway",
	"trunk",
	"primary",
	"secondary",
	"tertiary",
	"residential",
	// edge use
	"driveway",
	"parking_aisle",
	"parking",
	"alley",
	"emergency_access",
	"drive_through",
	// raw surface labels that are not also SurfaceBucket names
	"paved_smooth",
	"paved_rough",
	"gravel",
	"dirt",
	"sand",
	"impassable",
	// request vocabulary
	"break",
	"through",
	"map_snap",
	"walk_or_snap",
	"walk-or-snap",
];

// A quoted literal, or a bare object key (`motorway: 1`).
const LITERAL = new RegExp(
	`["'\`](${VALHALLA_LITERALS.join("|")})["'\`]|(?<![\\w.$])(${VALHALLA_LITERALS.join("|")})\\s*:(?!:)`,
	"g",
);

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

async function consumerFiles(): Promise<string[]> {
	const files = new Set<string>();
	for (const pattern of CONSUMERS) {
		for await (const file of new Bun.Glob(pattern).scan({ cwd: REPO })) {
			if (ADAPTER.has(file) || /\.(spec|test)\.ts$/.test(file)) continue;
			files.add(file);
		}
	}
	return [...files].sort();
}

describe("Valhalla vocabulary stops at ValhallaEngine", () => {
	it("scans the RoutingEngine's consumers (the guard is not vacuous)", async () => {
		const files = await consumerFiles();
		expect(files).toContain("apps/api/src/routing/routing-engine.ts");
		expect(files).toContain("apps/api/src/generation/routing-engine-port.ts");
		expect(files).toContain("packages/core/src/generation/snap.ts");
		expect(files).toContain("packages/core/src/generation/scoring.ts");
	});

	it("no consumer spells a Valhalla road class, edge use, surface label or request mode", async () => {
		const leaks: string[] = [];
		for (const file of await consumerFiles()) {
			const source = stripComments(await Bun.file(join(REPO, file)).text());
			for (const match of source.matchAll(LITERAL)) leaks.push(`${file}: ${match[0]}`);
		}
		expect(leaks).toEqual([]);
	});

	it("the adapter is where they live", async () => {
		const source = await Bun.file(join(REPO, "apps/api/src/routing/valhalla-engine.ts")).text();
		for (const literal of ["driveway", "through", "break", "map_snap", "walk_or_snap"]) {
			expect(source).toContain(`"${literal}"`);
		}
		expect(source).toContain('motorway: "busy"');
		expect(source).toContain('secondary: "moderate"');
	});
});
