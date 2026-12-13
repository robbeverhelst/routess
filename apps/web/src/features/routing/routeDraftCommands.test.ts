import { beforeEach, describe, expect, it, vi } from "bun:test";

import type { RoutingPreferences, Waypoint } from "@routess/core";

import { emptyHistory } from "@/features/routing/draft/history";
import { routeDraftCommands } from "@/features/routing/routeDraftCommands";
import { useRoutingStore } from "@/features/routing/routingStore";

Object.defineProperty(window, "localStorage", {
	value: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() },
});

const A: Waypoint = { coord: [3.7, 51.05], type: "routed" };
const B: Waypoint = { coord: [3.75, 51.07], type: "routed" };
const C: Waypoint = { coord: [3.8, 51.1], type: "routed" };

const PREFS: RoutingPreferences = { surfacePreference: "paved", avoidFerries: true, avoidHighways: true };

const state = () => useRoutingStore.getState();

function seed(waypoints: Waypoint[]) {
	useRoutingStore.setState({
		waypoints,
		routePath: [],
		distanceMeters: null,
		durationSeconds: null,
		isOfflineRoute: false,
		hasRoute: false,
		isMapLocked: false,
		history: emptyHistory<Waypoint[]>(),
		canUndo: false,
		canRedo: false,
		mode: { kind: "unsaved" },
		activity: undefined,
		routingPreferences: null,
		creationSource: "manual",
	});
}

describe("routeDraftCommands", () => {
	beforeEach(() => seed([A, B]));

	describe("undoable edits record one WaypointHistory step", () => {
		it("replaceWaypoints", () => {
			routeDraftCommands.replaceWaypoints([B, A]);
			expect(state().waypoints).toEqual([B, A]);
			expect(state().history.past).toEqual([[A, B]]);
			state().undo();
			expect(state().waypoints).toEqual([A, B]);
		});

		it("removeWaypoint", () => {
			seed([A, B, C]);
			routeDraftCommands.removeWaypoint(1);
			expect(state().waypoints).toEqual([A, C]);
			expect(state().history.past).toEqual([[A, B, C]]);
		});

		it("setWaypointType", () => {
			routeDraftCommands.setWaypointType(1, "direct");
			expect(state().waypoints[1].type).toBe("direct");
			expect(state().history.past).toEqual([[A, B]]);
		});

		it("clear", () => {
			routeDraftCommands.clear();
			expect(state().waypoints).toEqual([]);
			expect(state().canUndo).toBe(true);
			state().undo();
			expect(state().waypoints).toEqual([A, B]);
		});
	});

	it("nameWaypoint names without recording an undo step", () => {
		routeDraftCommands.nameWaypoint(0, "  Home ");
		expect(state().waypoints[0].name).toBe("Home");
		expect(state().canUndo).toBe(false);
	});

	it("renameRoute renames only a draft that edits a saved Route", () => {
		routeDraftCommands.renameRoute("Ignored");
		expect(state().mode).toEqual({ kind: "unsaved" });

		const baseline = {
			name: "Old",
			activity: undefined,
			visibility: "private" as const,
			tags: [],
			description: undefined,
			waypoints: [A, B],
		};
		useRoutingStore.setState({ mode: { kind: "editing", routeId: 7, name: "Old", baseline } });
		routeDraftCommands.renameRoute("New");
		expect(state().mode).toEqual({ kind: "editing", routeId: 7, name: "New", baseline });
	});

	it("unbind drops the binding to a saved Route and keeps the Waypoints", () => {
		useRoutingStore.setState({
			mode: {
				kind: "editing",
				routeId: 7,
				name: "Saved",
				baseline: {
					name: "Saved",
					activity: "run",
					visibility: "public",
					tags: [],
					description: undefined,
					waypoints: [A, B],
				},
			},
		});
		routeDraftCommands.unbind();
		expect(state().mode).toEqual({ kind: "unsaved" });
		expect(state().waypoints).toEqual([A, B]);
	});

	it("setActivity, setRoutingPreferences and setMapLocked set the draft's fields", () => {
		routeDraftCommands.setActivity("cycle");
		routeDraftCommands.setRoutingPreferences(PREFS);
		routeDraftCommands.setMapLocked(true);
		expect(state().activity).toBe("cycle");
		expect(state().routingPreferences).toEqual(PREFS);
		expect(state().isMapLocked).toBe(true);
		expect(state().canUndo).toBe(false);
	});

	it("markGenerated marks a picked GenerationCandidate with its routed metrics", () => {
		routeDraftCommands.markGenerated({
			activity: "walk",
			preferences: PREFS,
			metrics: { distanceMeters: 5200, durationSeconds: 3900, isOffline: false },
		});
		expect(state().activity).toBe("walk");
		expect(state().routingPreferences).toEqual(PREFS);
		expect(state().creationSource).toBe("generated");
		expect(state().provenance).toBeNull();
		expect(state().forkedFromExternalRouteId).toBeNull();
		expect(state().distanceMeters).toBe(5200);
		expect(state().durationSeconds).toBe(3900);
		expect(state().isOfflineRoute).toBe(false);
	});
});
