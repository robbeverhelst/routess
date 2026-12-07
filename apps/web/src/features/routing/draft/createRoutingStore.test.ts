import { afterEach, describe, expect, it } from "bun:test";

import type { Coordinate, Waypoint } from "@routess/core";

import { createQuotaSafeStorage, createRoutingStore, type RouteBaseline } from "./createRoutingStore";

// The RoutingStore through its actions and its persisted snapshot, on a
// stubbed localStorage. Quota trimming has its own file
// (createRoutingStore.quota.test.ts).

const STORE_KEY = "routing-store";

interface LogCall {
	level: "info" | "warn" | "error";
	args: unknown[];
}

function makeLogger() {
	const calls: LogCall[] = [];
	const logger = {
		info: (...args: unknown[]) => void calls.push({ level: "info", args }),
		warn: (...args: unknown[]) => void calls.push({ level: "warn", args }),
		error: (...args: unknown[]) => void calls.push({ level: "error", args }),
		debug: () => undefined,
	};
	return { logger: logger as never, calls };
}

type StorageBehaviour = { getItem?: () => never; setItem?: () => never; removeItem?: () => never };

function stubLocalStorage(initial: Record<string, string> = {}, behaviour: StorageBehaviour = {}) {
	const data = new Map(Object.entries(initial));
	const stub = {
		getItem: behaviour.getItem ?? ((name: string) => data.get(name) ?? null),
		setItem: behaviour.setItem ?? ((name: string, value: string) => void data.set(name, value)),
		removeItem: behaviour.removeItem ?? ((name: string) => void data.delete(name)),
	};
	Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
	return data;
}

const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
	if (originalDescriptor) Object.defineProperty(globalThis, "localStorage", originalDescriptor);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

function makeStore(initial: Record<string, string> = {}) {
	const data = stubLocalStorage(initial);
	const { logger, calls } = makeLogger();
	const store = createRoutingStore(logger);
	const persisted = () =>
		JSON.parse(data.get(STORE_KEY) ?? "null") as { state: Record<string, unknown>; version: number };
	return { store, data, calls, persisted };
}

const A: Coordinate = [3.7, 51.05];
const B: Coordinate = [3.8, 51.1];
const C: Coordinate = [3.9, 51.2];

const BASELINE: RouteBaseline = {
	name: "Saved loop",
	activity: "cycle",
	visibility: "private",
	tags: [],
	description: undefined,
	waypoints: [{ coord: A, type: "routed" }],
};

describe("RoutingStore initial state", () => {
	it("starts as an empty unsaved manual draft", () => {
		const { store } = makeStore();
		const state = store.getState();
		expect(state.waypoints).toEqual([]);
		expect(state.routePath).toEqual([]);
		expect(state.distanceMeters).toBeNull();
		expect(state.durationSeconds).toBeNull();
		expect(state.isOfflineRoute).toBe(false);
		expect(state.hasRoute).toBe(false);
		expect(state.isComputingElevation).toBe(false);
		expect(state.isComputingRoute).toBe(false);
		expect(state.isMapLocked).toBe(false);
		expect(state.mode).toEqual({ kind: "unsaved" });
		expect(state.activity).toBeUndefined();
		expect(state.routingPreferences).toBeNull();
		expect(state.creationSource).toBe("manual");
		expect(state.forkedFromExternalRouteId).toBeNull();
		expect(state.provenance).toBeNull();
		expect(state.history).toEqual({ past: [], future: [] });
		expect(state.canUndo).toBe(false);
		expect(state.canRedo).toBe(false);
	});
});

describe("RoutingStore waypoints", () => {
	it("adds, removes and replaces waypoints", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().addWaypoint(A, "routed");
		s().addWaypoint(B, "direct");
		s().addWaypoint(C, "routed");
		expect(s().waypoints).toEqual([
			{ coord: A, type: "routed" },
			{ coord: B, type: "direct" },
			{ coord: C, type: "routed" },
		]);

		s().removeWaypoint(1);
		expect(s().waypoints.map((w) => w.coord)).toEqual([A, C]);
		s().removeWaypoint(9);
		expect(s().waypoints).toHaveLength(2);

		const replacement: Waypoint[] = [{ coord: B, type: "routed", name: "Start" }];
		s().setWaypoints(replacement);
		expect(s().waypoints).toBe(replacement);
	});

	it("updates coordinates in order, keeping type and name and leaving extra waypoints alone", () => {
		const { store } = makeStore();
		store.getState().setWaypoints([
			{ coord: A, type: "direct", name: "Home" },
			{ coord: B, type: "routed" },
			{ coord: C, type: "routed" },
		]);

		store.getState().updateWaypointCoords([
			[1, 1],
			[2, 2],
		]);

		expect(store.getState().waypoints).toEqual([
			{ coord: [1, 1], type: "direct", name: "Home" },
			{ coord: [2, 2], type: "routed" },
			{ coord: C, type: "routed" },
		]);
	});

	it("sets one waypoint's type, and trims its name, clearing a blank one", () => {
		const { store } = makeStore();
		store.getState().setWaypoints([
			{ coord: A, type: "routed" },
			{ coord: B, type: "routed", name: "Old" },
		]);

		store.getState().setWaypointType(0, "direct");
		store.getState().setWaypointName(0, "  Café  ");
		store.getState().setWaypointName(1, "   ");
		expect(store.getState().waypoints).toEqual([
			{ coord: A, type: "direct", name: "Café" },
			{ coord: B, type: "routed", name: undefined },
		]);

		store.getState().setWaypointName(0, undefined);
		expect(store.getState().waypoints[0].name).toBeUndefined();
	});

	it("clearWaypoints resets the draft but keeps activity, preferences, map lock and history", () => {
		const { store } = makeStore();
		const s = () => store.getState();
		s().addWaypoint(A, "routed");
		s().saveSnapshot();
		s().setRoutePath([A, B]);
		s().setRouteMetrics({ distanceMeters: 1200, durationSeconds: 300, isOffline: true });
		s().setHasRoute(true);
		s().setElevation({ gainMeters: 10, lossMeters: 5, profile: [{ distanceMeters: 0, elevationMeters: 3 }] });
		s().setIsComputingElevation(true);
		s().setIsComputingRoute(true);
		s().setMode({ kind: "editing", routeId: 4, name: "Loop", baseline: BASELINE });
		s().setCreationSource("imported", { provenance: "gpx-import", forkedFromExternalRouteId: 9 });
		s().setActivity("walk");
		s().setRoutingPreferences({ surfacePreference: "paved", avoidFerries: true, avoidHighways: false });
		s().setIsMapLocked(true);

		s().clearWaypoints();

		expect(s().waypoints).toEqual([]);
		expect(s().routePath).toEqual([]);
		expect(s().distanceMeters).toBeNull();
		expect(s().durationSeconds).toBeNull();
		expect(s().isOfflineRoute).toBe(false);
		expect(s().hasRoute).toBe(false);
		expect(s().elevationGain).toBeUndefined();
		expect(s().elevationLoss).toBeUndefined();
		expect(s().elevationProfile).toBeUndefined();
		expect(s().isComputingElevation).toBe(false);
		expect(s().mode).toEqual({ kind: "unsaved" });
		expect(s().creationSource).toBe("manual");
		expect(s().forkedFromExternalRouteId).toBeNull();
		expect(s().provenance).toBeNull();
		// Not part of the reset.
		expect(s().isComputingRoute).toBe(true);
		expect(s().activity).toBe("walk");
		expect(s().routingPreferences).toEqual({ surfacePreference: "paved", avoidFerries: true, avoidHighways: false });
		expect(s().isMapLocked).toBe(true);
		expect(s().canUndo).toBe(true);
	});
});

describe("RoutingStore route path, metrics and elevation", () => {
	it("sets and clears each piece independently", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().setRoutePath([A, B]);
		s().setRouteMetrics({ distanceMeters: 1200, durationSeconds: 300, isOffline: true });
		s().setElevation({ gainMeters: 10, lossMeters: 5, profile: [{ distanceMeters: 0, elevationMeters: 3 }] });
		expect(s().routePath).toEqual([A, B]);
		expect([s().distanceMeters, s().durationSeconds, s().isOfflineRoute]).toEqual([1200, 300, true]);
		expect([s().elevationGain, s().elevationLoss]).toEqual([10, 5]);
		expect(s().elevationProfile).toEqual([{ distanceMeters: 0, elevationMeters: 3 }]);

		s().clearRoutePath();
		expect(s().routePath).toEqual([]);
		expect(s().distanceMeters).toBe(1200);

		s().clearRouteMetrics();
		expect([s().distanceMeters, s().durationSeconds, s().isOfflineRoute]).toEqual([null, null, false]);
		expect(s().elevationGain).toBe(10);

		s().clearElevation();
		expect([s().elevationGain, s().elevationLoss, s().elevationProfile]).toEqual([undefined, undefined, undefined]);
	});
});

describe("RoutingStore draft mode", () => {
	it("renames an editing draft with a trimmed name; ignores blank names and unsaved drafts", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().setEditingName("Ignored while unsaved");
		expect(s().mode).toEqual({ kind: "unsaved" });

		s().setMode({ kind: "editing", routeId: 4, name: "Loop", baseline: BASELINE });
		s().setEditingName("  Evening loop ");
		expect(s().mode).toEqual({ kind: "editing", routeId: 4, name: "Evening loop", baseline: BASELINE });

		const before = s().mode;
		s().setEditingName("   ");
		s().setEditingName("Evening loop");
		expect(s().mode).toBe(before);
	});

	it("rebases an editing draft, taking the baseline's name; ignores unsaved drafts", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().setBaseline(BASELINE);
		expect(s().mode).toEqual({ kind: "unsaved" });

		s().setMode({ kind: "editing", routeId: 4, name: "Draft name", baseline: { ...BASELINE, name: "Old" } });
		s().setBaseline(BASELINE);
		expect(s().mode).toEqual({ kind: "editing", routeId: 4, name: "Saved loop", baseline: BASELINE });
	});

	it("records the creation source with its origin, never keeping an external-fork provenance", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().setCreationSource("imported", { provenance: "gpx-import" });
		expect([s().creationSource, s().provenance, s().forkedFromExternalRouteId]).toEqual([
			"imported",
			"gpx-import",
			null,
		]);

		s().setCreationSource("generated", { provenance: "external-fork", forkedFromExternalRouteId: 12 });
		expect([s().creationSource, s().provenance, s().forkedFromExternalRouteId]).toEqual(["generated", null, 12]);

		s().setCreationSource("manual");
		expect([s().creationSource, s().provenance, s().forkedFromExternalRouteId]).toEqual(["manual", null, null]);
	});
});

describe("RoutingStore history", () => {
	it("undoes and redoes waypoint snapshots, tracking canUndo/canRedo", () => {
		const { store } = makeStore();
		const s = () => store.getState();

		s().saveSnapshot(); // []
		s().addWaypoint(A, "routed");
		s().saveSnapshot(); // [A]
		s().addWaypoint(B, "routed");
		expect([s().canUndo, s().canRedo]).toEqual([true, false]);

		s().undo();
		expect(s().waypoints.map((w) => w.coord)).toEqual([A]);
		expect([s().canUndo, s().canRedo]).toEqual([true, true]);

		s().undo();
		expect(s().waypoints).toEqual([]);
		expect([s().canUndo, s().canRedo]).toEqual([false, true]);

		s().redo();
		expect(s().waypoints.map((w) => w.coord)).toEqual([A]);
		s().redo();
		expect(s().waypoints.map((w) => w.coord)).toEqual([A, B]);
		expect([s().canUndo, s().canRedo]).toEqual([true, false]);
	});

	it("snapshots are copies: later edits do not change them", () => {
		const { store } = makeStore();
		const s = () => store.getState();
		s().addWaypoint(A, "routed");
		s().saveSnapshot();
		s().setWaypointType(0, "direct");

		s().undo();

		expect(s().waypoints).toEqual([{ coord: A, type: "routed" }]);
	});

	it("warns and leaves state alone when there is nothing to undo or redo", () => {
		const { store, calls } = makeStore();
		const before = store.getState();

		store.getState().undo();
		store.getState().redo();

		expect(store.getState()).toBe(before);
		expect(calls.filter((c) => c.level === "warn").map((c) => c.args[0])).toEqual([
			"[RoutingStore] No actions to undo",
			"[RoutingStore] No actions to redo",
		]);
	});

	it("keeps the 50 most recent snapshots", () => {
		const { store } = makeStore();
		for (let i = 0; i < 60; i++) {
			store.getState().setWaypoints([{ coord: [i, i], type: "routed" }]);
			store.getState().saveSnapshot();
		}
		expect(store.getState().history.past).toHaveLength(50);
		expect(store.getState().history.past[0]).toEqual([{ coord: [10, 10], type: "routed" }]);
	});

	it("clearHistory empties both stacks", () => {
		const { store } = makeStore();
		store.getState().saveSnapshot();
		store.getState().undo();

		store.getState().clearHistory();

		expect(store.getState().history).toEqual({ past: [], future: [] });
		expect([store.getState().canUndo, store.getState().canRedo]).toEqual([false, false]);
	});
});

describe("RoutingStore persistence", () => {
	it("persists the draft under routing-store at version 4, without transient flags", () => {
		const { store, persisted } = makeStore();
		store.getState().addWaypoint(A, "routed");
		store.getState().setActivity("cycle");
		store.getState().setElevation({ gainMeters: 10, lossMeters: 5, profile: [] });
		store.getState().setIsComputingRoute(true);
		store.getState().setIsComputingElevation(true);

		const snapshot = persisted();

		expect(snapshot.version).toBe(4);
		expect(Object.keys(snapshot.state).sort()).toEqual(
			[
				"waypoints",
				"routePath",
				"distanceMeters",
				"durationSeconds",
				"isOfflineRoute",
				"hasRoute",
				"elevationGain",
				"elevationLoss",
				"elevationProfile",
				"isMapLocked",
				"mode",
				"activity",
				"routingPreferences",
				"creationSource",
				"forkedFromExternalRouteId",
				"provenance",
				"history",
				"canUndo",
				"canRedo",
			].sort(),
		);
		expect(snapshot.state.waypoints).toEqual([{ coord: A, type: "routed" }]);
		expect(snapshot.state).not.toHaveProperty("isComputingRoute");
		expect(snapshot.state).not.toHaveProperty("isComputingElevation");
	});

	it("rehydrates a version 4 snapshot as is", () => {
		const state = {
			waypoints: [{ coord: A, type: "direct" }],
			mode: { kind: "editing", routeId: 4, name: "Loop", baseline: BASELINE },
			activity: "run",
			canUndo: true,
			history: { past: [[]], future: [] },
		};
		const { store } = makeStore({ [STORE_KEY]: JSON.stringify({ state, version: 4 }) });

		expect(store.getState().waypoints).toEqual([{ coord: A, type: "direct" }]);
		expect(store.getState().mode).toEqual(state.mode as never);
		expect(store.getState().activity).toBe("run");
		expect(store.getState().canUndo).toBe(true);
	});

	it("migrates a v0 snapshot: coordinates + directFlags become waypoints, undo stacks and metric strings go", () => {
		const v0 = {
			waypoints: [A, B, C],
			directFlags: [false, true],
			undoStack: [[A]],
			redoStack: [[B]],
			routeDistance: "12 km",
			routeDuration: "40 min",
			routePath: [A, B],
			hasRoute: true,
		};
		const { store, persisted } = makeStore({ [STORE_KEY]: JSON.stringify({ state: v0, version: 0 }) });
		const state = store.getState() as unknown as Record<string, unknown>;

		expect(state.waypoints).toEqual([
			{ coord: A, type: "routed" },
			{ coord: B, type: "direct" },
			{ coord: C, type: "routed" },
		]);
		expect(state.routePath).toEqual([A, B]);
		expect(state.hasRoute).toBe(true);
		for (const dropped of ["directFlags", "undoStack", "redoStack", "routeDistance", "routeDuration"]) {
			expect(state).not.toHaveProperty(dropped);
		}
		// Fields the old snapshot never had keep their defaults.
		expect(state.mode).toEqual({ kind: "unsaved" });
		expect(state.routingPreferences).toBeNull();
		// Hydration writes the migrated snapshot back at the current version.
		store.getState().setHasRoute(true);
		expect(persisted().version).toBe(4);
	});

	it("migrates a v0 snapshot without waypoints to an empty list", () => {
		const { store } = makeStore({ [STORE_KEY]: JSON.stringify({ state: { hasRoute: false }, version: 0 }) });
		expect(store.getState().waypoints).toEqual([]);
	});

	it("migrates a v1 snapshot by dropping only the metric strings", () => {
		const v1 = { waypoints: [{ coord: A, type: "routed" }], routeDistance: "1 km", routeDuration: "3 min" };
		const { store } = makeStore({ [STORE_KEY]: JSON.stringify({ state: v1, version: 1 }) });
		const state = store.getState() as unknown as Record<string, unknown>;

		expect(state.waypoints).toEqual([{ coord: A, type: "routed" }]);
		expect(state).not.toHaveProperty("routeDistance");
		expect(state).not.toHaveProperty("routeDuration");
	});

	it("leaves v2 and v3 snapshots unchanged, defaults filling the newer fields", () => {
		const v3 = { waypoints: [{ coord: A, type: "routed" }], activity: "cycle", routeDistance: "kept" };
		const { store } = makeStore({ [STORE_KEY]: JSON.stringify({ state: v3, version: 3 }) });
		const state = store.getState() as unknown as Record<string, unknown>;

		expect(state.activity).toBe("cycle");
		expect(state.routeDistance).toBe("kept");
		expect(state.routingPreferences).toBeNull();
	});
});

describe("createQuotaSafeStorage failure handling", () => {
	const quota = () => {
		throw new DOMException("quota", "QuotaExceededError");
	};

	it("reads null when localStorage throws, and swallows a failing removeItem", () => {
		stubLocalStorage(
			{},
			{
				getItem: () => {
					throw new Error("SecurityError");
				},
				removeItem: () => {
					throw new Error("SecurityError");
				},
			},
		);
		const storage = createQuotaSafeStorage(makeLogger().logger);

		expect(storage.getItem(STORE_KEY)).toBeNull();
		expect(() => storage.removeItem(STORE_KEY)).not.toThrow();
	});

	it("rethrows a setItem error that is not a quota error", () => {
		stubLocalStorage(
			{},
			{
				setItem: () => {
					throw new Error("disk on fire");
				},
			},
		);
		const storage = createQuotaSafeStorage(makeLogger().logger);

		expect(() => storage.setItem(STORE_KEY, "{}")).toThrow("disk on fire");
	});

	it("gives up quietly on a quota error for a payload without state", () => {
		stubLocalStorage({}, { setItem: quota });
		const { logger, calls } = makeLogger();

		createQuotaSafeStorage(logger).setItem(STORE_KEY, JSON.stringify({ version: 4 }));

		expect(calls).toEqual([]);
	});

	it("logs an error when even the fully trimmed snapshot does not fit", () => {
		stubLocalStorage({}, { setItem: quota });
		const { logger, calls } = makeLogger();

		createQuotaSafeStorage(logger).setItem(STORE_KEY, JSON.stringify({ state: { waypoints: [] }, version: 4 }));

		expect(calls.map((c) => [c.level, c.args[0]])).toEqual([
			["error", "[RoutingStore] Could not persist snapshot even after trimming all derived state"],
		]);
	});

	it("logs an error when the payload cannot be parsed for trimming", () => {
		stubLocalStorage({}, { setItem: quota });
		const { logger, calls } = makeLogger();

		createQuotaSafeStorage(logger).setItem(STORE_KEY, "{not json");

		expect(calls.map((c) => [c.level, c.args[0]])).toEqual([
			["error", "[RoutingStore] Failed to persist trimmed snapshot:"],
		]);
	});

	it("logs which fields it dropped when a trimmed snapshot fits", () => {
		let attempts = 0;
		const data = stubLocalStorage(
			{},
			{
				setItem: ((name: string, value: string) => {
					attempts++;
					if (attempts < 3) quota();
					data.set(name, value);
				}) as never,
			},
		);
		const { logger, calls } = makeLogger();

		createQuotaSafeStorage(logger).setItem(STORE_KEY, JSON.stringify({ state: { history: {} }, version: 4 }));

		expect(calls.map((c) => [c.level, c.args[0]])).toEqual([
			["warn", "[RoutingStore] localStorage quota exceeded; dropped history, elevationProfile from persisted snapshot"],
		]);
		expect(JSON.parse(data.get(STORE_KEY) ?? "{}").state).toEqual({
			history: { past: [], future: [] },
			canUndo: false,
			canRedo: false,
		});
	});

	it("a non-quota error during a trim retry is logged, not thrown", () => {
		let attempts = 0;
		stubLocalStorage(
			{},
			{
				setItem: (() => {
					attempts++;
					if (attempts === 1) quota();
					throw new Error("disk on fire");
				}) as never,
			},
		);
		const { logger, calls } = makeLogger();

		expect(() =>
			createQuotaSafeStorage(logger).setItem(STORE_KEY, JSON.stringify({ state: {}, version: 4 })),
		).not.toThrow();
		expect(calls.map((c) => [c.level, c.args[0]])).toEqual([
			["error", "[RoutingStore] Failed to persist trimmed snapshot:"],
		]);
	});
});
