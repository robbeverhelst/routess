import type { RouteActivity, RoutingPreferences, Waypoint, WaypointType } from "@routess/core";

import type { RouteMetrics } from "./draft/createRoutingStore";
import { useRoutingStore } from "./routingStore";

// The map-free RouteDraft edits: what panels, modals and overlays change on the
// draft without a Mapbox map. RouteDraftEditor owns every edit that needs the
// map (snapping, route calculation, loading); these work before the map has
// loaded, when the editor is still null. Together they are the only way code
// outside `features/routing/` changes the RouteDraft; the store's setters stay
// inside this folder (guarded by routeDraftBoundary.test.ts).
//
// "Undoable" commands record a WaypointHistory snapshot before the edit, so the
// edit is one undo away. Callers still decide whether to recalculate.

const store = () => useRoutingStore.getState();

export const routeDraftCommands = {
	/** Undoable: replaces the Waypoint list (reorder, reverse, back to start, search pick). */
	replaceWaypoints(waypoints: Waypoint[]): void {
		const s = store();
		s.saveSnapshot();
		s.setWaypoints(waypoints);
	},

	/** Undoable: removes the Waypoint at `index`. */
	removeWaypoint(index: number): void {
		const s = store();
		s.saveSnapshot();
		s.removeWaypoint(index);
	},

	/** Undoable: sets a Waypoint's Type (routed or direct). */
	setWaypointType(index: number, type: WaypointType): void {
		const s = store();
		s.saveSnapshot();
		s.setWaypointType(index, type);
	},

	/** Undoable: removes every Waypoint. */
	clear(): void {
		const s = store();
		s.saveSnapshot();
		s.clearWaypoints();
	},

	/** Names a Waypoint. Not undoable. */
	nameWaypoint(index: number, name: string | undefined): void {
		store().setWaypointName(index, name);
	},

	/** Renames the saved Route being edited. */
	renameRoute(name: string): void {
		store().setEditingName(name);
	},

	/** Drops the draft's binding to a saved Route; the next Save creates a new one. */
	unbind(): void {
		store().setMode({ kind: "unsaved" });
	},

	setActivity(activity: RouteActivity | undefined): void {
		store().setActivity(activity);
	},

	setRoutingPreferences(preferences: RoutingPreferences | null): void {
		store().setRoutingPreferences(preferences);
	},

	setMapLocked(locked: boolean): void {
		store().setIsMapLocked(locked);
	},

	/** Marks a just-loaded draft as a picked GenerationCandidate, with its routed metrics. */
	markGenerated(candidate: { activity: RouteActivity; preferences: RoutingPreferences; metrics: RouteMetrics }): void {
		const s = store();
		s.setActivity(candidate.activity);
		s.setRoutingPreferences(candidate.preferences);
		s.setCreationSource("generated");
		s.setRouteMetrics(candidate.metrics);
	},
};
