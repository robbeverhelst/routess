import { describe, expect, it } from "bun:test";

import type { Coordinate } from "../types";
import { destinationPoint, loopRadiusKm } from "./fan";
import {
	bearingAlreadySeen,
	MIN_EDGE_REACH,
	pickViaEdge,
	type SnapEdge,
	snapLocatePoints,
	snapPlans,
	SURFACE_NUDGE_RADIUS_M,
} from "./snap";
import type { CandidatePlan } from "./types";

const GHENT: Coordinate = [3.7174, 51.0543];

const road = (coordinate: Coordinate, extra: Partial<SnapEdge> = {}): SnapEdge => ({
	coordinate,
	distanceM: 5,
	reach: 50,
	serviceWay: false,
	...extra,
});

describe("pickViaEdge", () => {
	it("returns null when there is nothing to snap onto", () => {
		expect(pickViaEdge(undefined, "mixed")).toBeNull();
		expect(pickViaEdge([], "mixed")).toBeNull();
	});

	it("skips a nearer driveway for the nearest real road", () => {
		const driveway = road([1, 1], { serviceWay: true, distanceM: 3 });
		const street = road([2, 2], { distanceM: 20 });
		expect(pickViaEdge([driveway, street], "mixed")).toBe(street);
	});

	it("skips a nearer dead-end pocket below the minimum reach", () => {
		const stub = road([1, 1], { reach: MIN_EDGE_REACH - 1, distanceM: 3 });
		const street = road([2, 2], { reach: MIN_EDGE_REACH, distanceM: 20 });
		expect(pickViaEdge([stub, street], "mixed")).toBe(street);
	});

	it("falls back to the nearest edge when every edge is a bad one", () => {
		const driveway = road([1, 1], { serviceWay: true, distanceM: 3 });
		const parking = road([2, 2], { serviceWay: true, distanceM: 8 });
		expect(pickViaEdge([parking, driveway], "mixed")).toBe(driveway);
	});

	it("nudges onto a farther edge on the preferred surface", () => {
		const tarmac = road([1, 1], { surface: "paved", distanceM: 5 });
		const gravel = road([2, 2], { surface: "unpaved", distanceM: 120 });
		expect(pickViaEdge([tarmac, gravel], "unpaved")).toBe(gravel);
		expect(pickViaEdge([tarmac, gravel], "mixed")).toBe(tarmac);
	});

	it("never nudges onto an edge whose surface the engine did not report", () => {
		const tarmac = road([1, 1], { surface: "paved", distanceM: 5 });
		const unknown = road([2, 2], { distanceM: 20 });
		expect(pickViaEdge([tarmac, unknown], "unpaved")).toBe(tarmac);
	});

	it("keeps the nearest edge when nothing in range matches the preference", () => {
		const near = road([1, 1], { surface: "paved", distanceM: 5 });
		const far = road([2, 2], { surface: "paved", distanceM: 50 });
		expect(pickViaEdge([far, near], "unpaved")).toBe(near);
	});
});

describe("snapLocatePoints", () => {
	const plans: CandidatePlan[] = [
		{ bearingDeg: 0, viaPoints: [[1, 2]] },
		{
			bearingDeg: 90,
			viaPoints: [
				[3, 4],
				[5, 6],
			],
		},
	];

	it("asks for the start, then every via in plan order", () => {
		expect(snapLocatePoints(GHENT, plans, "mixed")).toEqual([
			{ lat: GHENT[1], lon: GHENT[0] },
			{ lat: 2, lon: 1 },
			{ lat: 4, lon: 3 },
			{ lat: 6, lon: 5 },
		]);
	});

	it("puts the end second and widens only the vias for a strict preference", () => {
		const points = snapLocatePoints(GHENT, plans, "unpaved", [9, 9]);
		expect(points[0]).toEqual({ lat: GHENT[1], lon: GHENT[0] });
		expect(points[1]).toEqual({ lat: 9, lon: 9 });
		for (const point of points.slice(2)) expect(point.radiusM).toBe(SURFACE_NUDGE_RADIUS_M);
	});
});

describe("snapPlans", () => {
	const target = 30;
	const near = (point: Coordinate, km = 0.01): Coordinate => destinationPoint(point, 0, km);
	const viaA = destinationPoint(GHENT, 0, 5);
	const viaB = destinationPoint(GHENT, 90, 5);
	const plan: CandidatePlan = {
		bearingDeg: 0,
		viaPoints: [viaA, viaB],
		viaAnchors: [{ coordinate: viaA, ref: "7" }, undefined],
	};
	const policy = { start: GHENT, targetDistanceKm: target, surfacePreference: "mixed" as const };

	it("moves vias to their snapped edge and keeps the anchors aligned", () => {
		const result = snapPlans(
			[plan],
			[{ edges: [road(GHENT)] }, { edges: [road(near(viaA))] }, { edges: [road(near(viaB))] }],
			policy,
		);
		expect(result).toEqual({
			plans: [{ bearingDeg: 0, viaPoints: [near(viaA), near(viaB)], viaAnchors: plan.viaAnchors }],
		});
	});

	it("fails start_not_routable when the start has no edge or snaps too far", () => {
		expect(snapPlans([plan], [{ edges: [] }], policy)).toEqual({ failure: "start_not_routable" });
		expect(snapPlans([plan], [{ edges: [road(near(GHENT, 0.6))] }], policy)).toEqual({
			failure: "start_not_routable",
		});
	});

	it("fails end_not_routable when the end has no edge", () => {
		const end = destinationPoint(GHENT, 90, 15);
		expect(snapPlans([], [{ edges: [road(GHENT)] }, undefined], { ...policy, end })).toEqual({
			failure: "end_not_routable",
		});
	});

	it("never surface-nudges the start", () => {
		const tarmac = road(GHENT, { surface: "paved", distanceM: 5 });
		const gravel = road(near(GHENT, 0.3), { surface: "unpaved", distanceM: 300 });
		const result = snapPlans([], [{ edges: [gravel, tarmac] }], { ...policy, surfacePreference: "unpaved" });
		expect(result).toEqual({ plans: [] });
	});

	it("drops a plan when one via has no edge or snaps beyond half the loop radius", () => {
		const maxViaSnapKm = Math.max(0.5, loopRadiusKm(target) / 2);
		const tooFar = destinationPoint(viaB, 0, maxViaSnapKm + 0.1);
		const other: CandidatePlan = { bearingDeg: 180, viaPoints: [destinationPoint(GHENT, 180, 5)] };
		const located = [
			{ edges: [road(GHENT)] },
			{ edges: [road(viaA)] },
			{ edges: [road(tooFar)] },
			{ edges: [road(other.viaPoints[0])] },
		];
		const result = snapPlans([plan, other], located, policy);
		expect(result).toEqual({ plans: [{ bearingDeg: 180, viaPoints: other.viaPoints, viaAnchors: undefined }] });
		expect(snapPlans([plan], [{ edges: [road(GHENT)] }, { edges: [] }, { edges: [road(viaB)] }], policy)).toEqual({
			plans: [],
		});
	});

	it("drops a via whose only nearby edge is a far driveway, and keeps it when a real road is in range", () => {
		const farDriveway = road(destinationPoint(viaA, 0, 50), { serviceWay: true, distanceM: 3 });
		const onlyDriveway = [{ edges: [road(GHENT)] }, { edges: [farDriveway] }, { edges: [road(viaB)] }];
		expect(snapPlans([plan], onlyDriveway, policy)).toEqual({ plans: [] });

		const withRoad = [
			{ edges: [road(GHENT)] },
			{ edges: [farDriveway, road(viaA, { distanceM: 20 })] },
			{ edges: [road(viaB)] },
		];
		const result = snapPlans([plan], withRoad, policy);
		expect("plans" in result && result.plans[0].viaPoints).toEqual([viaA, viaB]);
	});
});

describe("bearingAlreadySeen", () => {
	it("matches strictly within 10° by default, across north", () => {
		expect(bearingAlreadySeen(95, [90])).toBe(true);
		expect(bearingAlreadySeen(357, [5])).toBe(true);
		// The bound is exclusive: exactly 10° apart is a different loop.
		expect(bearingAlreadySeen(100, [90])).toBe(false);
		expect(bearingAlreadySeen(355, [5])).toBe(false);
		expect(bearingAlreadySeen(90, undefined)).toBe(false);
	});
});
