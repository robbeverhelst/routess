import { describe, expect, it } from "bun:test";
import path from "node:path";

import type { RouteActions } from "@/features/routing/draft/createRoutingStore";

// ADR 0009: RouteDraftEditor (with routeDraftCommands for the map-free edits)
// is the only Interface for changing the RouteDraft. The store's setters stay
// inside `features/routing/`. Code elsewhere may read the store (selectors,
// getState() reads, subscribe) but not write it. Test files are exempt: they
// seed the store with setState.

// Every RouteActions key, checked against the type so a new action cannot be
// missed here.
const ACTIONS = {
	addWaypoint: true,
	removeWaypoint: true,
	setWaypoints: true,
	updateWaypointCoords: true,
	setWaypointType: true,
	setWaypointName: true,
	clearWaypoints: true,
	setRoutePath: true,
	clearRoutePath: true,
	setRouteMetrics: true,
	clearRouteMetrics: true,
	setHasRoute: true,
	setElevation: true,
	clearElevation: true,
	setIsComputingElevation: true,
	setIsComputingRoute: true,
	setIsMapLocked: true,
	setMode: true,
	setEditingName: true,
	setBaseline: true,
	setActivity: true,
	setRoutingPreferences: true,
	setCreationSource: true,
	saveSnapshot: true,
	undo: true,
	redo: true,
	clearHistory: true,
} satisfies Record<keyof RouteActions, true>;

const ACTION = Object.keys(ACTIONS).join("|");

/** Ways a file can reach a store setter, as human-readable findings. */
function findSetterAccess(source: string): string[] {
	const found: string[] = [];
	const add = (re: RegExp, label: (m: RegExpMatchArray) => string) => {
		for (const m of source.matchAll(re)) found.push(label(m));
	};

	add(/\buseRoutingStore\.setState\b/g, () => "useRoutingStore.setState");
	add(/\bcreateRoutingStore\s*\(/g, () => "createRoutingStore(");
	// useRoutingStore((s) => s.setMode)
	add(
		new RegExp(`useRoutingStore\\(\\s*\\(?\\s*(\\w+)\\s*\\)?\\s*=>\\s*\\1\\.(${ACTION})\\b`, "g"),
		(m) => `selector ${m[2]}`,
	);
	// useRoutingStore.getState().setMode(
	add(new RegExp(`useRoutingStore\\.getState\\(\\)\\s*\\.(${ACTION})\\b`, "g"), (m) => `getState().${m[1]}`);
	// const { setMode } = useRoutingStore.getState()
	for (const m of source.matchAll(/\{([^}]*)\}\s*=\s*useRoutingStore\.getState\(\)/g)) {
		for (const a of m[1].matchAll(new RegExp(`\\b(${ACTION})\\b`, "g"))) found.push(`destructure ${a[1]}`);
	}
	// const routing = useRoutingStore.getState(); routing.setMode(
	for (const m of source.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*useRoutingStore\.getState\(\)/g)) {
		add(new RegExp(`\\b${m[1]}\\.(${ACTION})\\b`, "g"), (a) => `${m[1]}.${a[1]}`);
	}
	return found;
}

describe("findSetterAccess", () => {
	it("finds each way of reaching a setter", () => {
		expect(findSetterAccess("useRoutingStore.setState({ waypoints: [] })")).toHaveLength(1);
		expect(findSetterAccess("const f = createRoutingStore(Logger);")).toHaveLength(1);
		expect(findSetterAccess("const set = useRoutingStore((s) => s.setMode);")).toEqual(["selector setMode"]);
		expect(findSetterAccess("useRoutingStore.getState().saveSnapshot();")).toEqual(["getState().saveSnapshot"]);
		expect(findSetterAccess("const { waypoints, setWaypoints } = useRoutingStore.getState();")).toHaveLength(1);
		expect(
			findSetterAccess("const routing = useRoutingStore.getState();\nrouting.setMode({ kind: 'unsaved' });"),
		).toEqual(["routing.setMode"]);
	});

	it("allows reads", () => {
		expect(findSetterAccess("const mode = useRoutingStore((s) => s.mode);")).toEqual([]);
		expect(findSetterAccess("const { waypoints, history } = useRoutingStore.getState();")).toEqual([]);
		expect(findSetterAccess("const state = useRoutingStore.getState();\nif (state.hasRoute) {}")).toEqual([]);
		expect(findSetterAccess("useRoutingStore.subscribe((s) => s.waypoints);")).toEqual([]);
		expect(findSetterAccess("routeDraftCommands.setMapLocked(true);")).toEqual([]);
		expect(
			findSetterAccess('import type { ElevationProfilePoint } from "@/features/routing/draft/createRoutingStore";'),
		).toEqual([]);
	});
});

describe("RouteDraft store boundary", () => {
	it("no file outside features/routing/ reaches a routingStore setter", async () => {
		const src = path.resolve(import.meta.dir, "../..");
		const offenders: string[] = [];
		for await (const rel of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: src })) {
			if (rel.startsWith("features/routing/")) continue;
			if (/\.test\.tsx?$/.test(rel) || rel.includes("__tests__/")) continue;
			const found = findSetterAccess(await Bun.file(path.join(src, rel)).text());
			for (const f of found) offenders.push(`${rel}: ${f}`);
		}
		expect(offenders).toEqual([]);
	});
});
