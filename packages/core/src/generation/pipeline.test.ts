import { describe, expect, it } from "bun:test";

import type { Coordinate } from "../types";
import { decodePolyline6, encodePolyline6 } from "../utils";
import { haversineDistance } from "../utils/geospatial";
import { bearingsForHeading, destinationPoint, planCandidate } from "./fan";
import { INACTIVE_ANCHORS } from "./lifecycle";
import { type GenerationInput, ROUTING_BUSY_POLICY, runGeneration } from "./pipeline";
import { type RouteLeg, RoutingBusy, type RoutingPort } from "./port";
import type { SnapEdge, SnapLocatePoint } from "./snap";
import type { CandidateEdge } from "./types";

const GHENT: Coordinate = [3.7174, 51.0543];

const LOOP: GenerationInput = {
	start: GHENT,
	targetDistanceKm: 30,
	heading: "any",
	surfacePreference: "mixed",
};

function circleLeg(center: Coordinate, lengthKm: number): RouteLeg {
	const loop: Coordinate[] = [];
	for (let deg = 0; deg < 360; deg += 15) loop.push(destinationPoint(center, deg, lengthKm / (2 * Math.PI)));
	loop.push(loop[0]);
	return { shape: encodePolyline6(loop), lengthKm, timeS: lengthKm * 180 };
}

// The routing port in memory. By default: every point snaps where it is,
// every route is a clean 30km circle, and every trace rides distinct ways
// (so candidates stay diverse). Tests override one call at a time.
class FakeRoutingPort implements RoutingPort {
	calls: string[] = [];
	locateHandler: (points: SnapLocatePoint[], n: number) => ({ edges: SnapEdge[] } | undefined)[] = (points) =>
		points.map((p) => ({ edges: [{ coordinate: [p.lon, p.lat], distanceM: 5, reach: 50, serviceWay: false }] }));
	routeHandler: (start: Coordinate, vias: Coordinate[], n: number, end: Coordinate) => RouteLeg[] | null = (start) => [
		circleLeg(start, 30),
	];
	traceHandler: (n: number) => CandidateEdge[] = (n) =>
		Array.from({ length: 24 }, (_, i) => ({
			wayId: n * 1000 + i,
			lengthKm: 30 / 24,
			surface: "paved",
			beginHeadingDeg: (i * 15) % 360,
			endHeadingDeg: (i * 15 + 10) % 360,
		}));
	isochroneHandler: (center: Coordinate, km: number) => Coordinate[] = (center, km) =>
		Array.from({ length: 37 }, (_, i) => destinationPoint(center, i * 10, km));

	private count(name: string): number {
		this.calls.push(name);
		return this.calls.filter((c) => c === name).length;
	}

	locate(points: SnapLocatePoint[]) {
		const n = this.count("locate");
		return Promise.resolve().then(() => this.locateHandler(points, n));
	}
	route(start: Coordinate, vias: Coordinate[], end: Coordinate) {
		const n = this.count("route");
		return Promise.resolve().then(() => this.routeHandler(start, vias, n, end));
	}
	traceEdges() {
		const n = this.count("trace");
		return Promise.resolve().then(() => this.traceHandler(n));
	}
	isochrone(center: Coordinate, km: number) {
		this.count("isochrone");
		return Promise.resolve().then(() => this.isochroneHandler(center, km));
	}
}

const busy = (): never => {
	throw new RoutingBusy();
};

describe("ROUTING_BUSY_POLICY", () => {
	it("fails the generation in the fan and the isochrone fallback, ends only the surface wave", () => {
		expect(ROUTING_BUSY_POLICY).toEqual({ fan: "fail", isochrone: "fail", "surface-wave": "end-tactic" });
	});
});

describe("runGeneration", () => {
	it("returns up to 3 diverse candidates and counts 17 engine calls for Heading any", async () => {
		const port = new FakeRoutingPort();
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toBeNull();
		expect(outcome.candidates).toHaveLength(3);
		expect(outcome.tactics).toEqual(["fan"]);
		expect(outcome.usedIsochroneFallback).toBe(false);
		// One locate plus a route and a trace for each of the 8 bearings.
		expect(outcome.engineCalls).toBe(17);
		expect(port.calls).toHaveLength(17);
	});

	it("counts 11 engine calls for a compass Heading", async () => {
		const outcome = await runGeneration({ ...LOOP, heading: "north" }, INACTIVE_ANCHORS, new FakeRoutingPort());
		expect(bearingsForHeading("north")).toHaveLength(5);
		expect(outcome.engineCalls).toBe(11);
	});

	it("reports all_bearings_excluded with zero engine calls", async () => {
		const port = new FakeRoutingPort();
		const outcome = await runGeneration(
			{ ...LOOP, excludeBearings: [0, 45, 90, 135, 180, 225, 270, 315] },
			INACTIVE_ANCHORS,
			port,
		);
		expect(outcome.failure).toEqual({ code: "all_bearings_excluded" });
		expect(outcome.engineCalls).toBe(0);
		expect(port.calls).toEqual([]);
	});

	it("reports start_not_routable after the one locate", async () => {
		const port = new FakeRoutingPort();
		port.locateHandler = (points) => points.map(() => ({ edges: [] }));
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toEqual({ code: "start_not_routable" });
		expect(outcome.engineCalls).toBe(1);
	});

	it("reports all_candidates_low_quality with the best Overlap", async () => {
		const port = new FakeRoutingPort();
		port.traceHandler = () => [
			{ wayId: 1, lengthKm: 15, surface: "paved", beginHeadingDeg: 90, endHeadingDeg: 90 },
			{ wayId: 1, lengthKm: 15, surface: "paved", beginHeadingDeg: 270, endHeadingDeg: 270 },
		];
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toEqual({ code: "all_candidates_low_quality", bestOverlapPct: 100 });
		expect(outcome.candidates).toEqual([]);
	});

	describe("a busy engine", () => {
		it("fails the generation when it sheds the fan's locate", async () => {
			const port = new FakeRoutingPort();
			port.locateHandler = busy;
			await expect(runGeneration(LOOP, INACTIVE_ANCHORS, port)).rejects.toBeInstanceOf(RoutingBusy);
		});

		it("fails the generation when the fan routes nothing and was shed, without trying the fallback", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = busy;
			await expect(runGeneration(LOOP, INACTIVE_ANCHORS, port)).rejects.toBeInstanceOf(RoutingBusy);
			expect(port.calls).not.toContain("isochrone");
		});

		it("drops only the shed candidate when the rest of the fan routes", async () => {
			const port = new FakeRoutingPort();
			const warnings: string[] = [];
			port.routeHandler = (start, _vias, n) => (n === 1 ? busy() : [circleLeg(start, 30)]);
			const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port, { warn: (m) => warnings.push(m) });
			expect(outcome.failure).toBeNull();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("Routing is busy");
		});

		it("fails the generation when it sheds the isochrone fallback", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = () => null;
			port.isochroneHandler = busy;
			await expect(runGeneration(LOOP, INACTIVE_ANCHORS, port)).rejects.toBeInstanceOf(RoutingBusy);
		});

		it("keeps the fan's candidates when it sheds the surface wave's probe locate", async () => {
			const port = new FakeRoutingPort();
			port.locateHandler = (points, n) => (n === 1 ? new FakeRoutingPort().locateHandler(points, n) : busy());
			const outcome = await runGeneration({ ...LOOP, surfacePreference: "unpaved" }, INACTIVE_ANCHORS, port);
			expect(outcome.tactics).toEqual(["fan", "surface-wave"]);
			expect(port.calls.filter((c) => c === "locate")).toHaveLength(2);
			expect(outcome.failure).toBeNull();
			expect(outcome.candidates.length).toBeGreaterThan(0);
		});

		it("keeps the fan's candidates when it sheds the surface wave's routes", async () => {
			const port = new FakeRoutingPort();
			let fanDone = false;
			port.locateHandler = (points, n) => {
				if (n === 2) fanDone = true;
				return new FakeRoutingPort().locateHandler(points, n);
			};
			port.routeHandler = (start) => (fanDone ? busy() : [circleLeg(start, 30)]);
			const outcome = await runGeneration({ ...LOOP, surfacePreference: "unpaved" }, INACTIVE_ANCHORS, port);
			expect(fanDone).toBe(true);
			expect(outcome.failure).toBeNull();
			expect(outcome.candidates.length).toBeGreaterThan(0);
		});
	});

	describe("isochrone fallback", () => {
		// Fan plans carry 3 vias, frontier plans 2: failing 3-via routes is
		// hostile geometry only the frontier tactic finds a way around.
		it("rescues a loop whose whole fan is unroutable", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = (start, vias) => (vias.length === 3 ? null : [circleLeg(start, 30)]);
			const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toBeNull();
			expect(outcome.usedIsochroneFallback).toBe(true);
			expect(outcome.tactics).toEqual(["fan", "isochrone"]);
			expect(outcome.candidates[0].plan.viaPoints).toHaveLength(2);
		});

		it("swallows any other failure and fails honestly with no_candidates_routable", async () => {
			const port = new FakeRoutingPort();
			const warnings: string[] = [];
			port.routeHandler = () => null;
			port.isochroneHandler = () => {
				throw new Error("upstream timeout");
			};
			const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port, { warn: (m) => warnings.push(m) });
			expect(outcome.failure).toEqual({ code: "no_candidates_routable" });
			expect(warnings).toEqual(["Isochrone fallback failed: upstream timeout"]);
		});

		it("never runs for a-to-b", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = () => null;
			const end = destinationPoint(GHENT, 90, 15);
			const outcome = await runGeneration({ ...LOOP, end, targetDistanceKm: 35 }, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toEqual({ code: "no_candidates_routable" });
			expect(port.calls).not.toContain("isochrone");
		});
	});

	it("runs a bounded number of candidates at once", async () => {
		const port = new FakeRoutingPort();
		let inFlight = 0;
		let peak = 0;
		const original = port.route.bind(port);
		port.route = async (start, vias, end) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			try {
				return await original(start, vias, end);
			} finally {
				inFlight--;
			}
		};
		await runGeneration(LOOP, INACTIVE_ANCHORS, port, { concurrency: 2 });
		expect(peak).toBe(2);
	});

	it("dedupes identical loops down to one candidate", async () => {
		const port = new FakeRoutingPort();
		port.traceHandler = () => new FakeRoutingPort().traceHandler(1);
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.candidates).toHaveLength(1);
	});

	it("keeps the refined plan when the first route misses the target badly", async () => {
		const port = new FakeRoutingPort();
		// The planned ring routes at double the target; the refined ring,
		// rescaled to half the size, routes on target.
		const ringKm = (vias: Coordinate[]) => Math.max(...vias.map((v) => haversineDistance(GHENT, v)));
		const plannedKm = ringKm(planCandidate(GHENT, 0, 30).viaPoints);
		port.routeHandler = (start, vias) => [circleLeg(start, ringKm(vias) > 0.75 * plannedKm ? 60 : 30)];
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(port.calls.filter((c) => c === "route")).toHaveLength(16);
		expect(outcome.candidates[0]?.distanceKm).toBe(30);
	});

	it("drops every plan whose vias are off-network and fails with no_candidates_routable", async () => {
		const port = new FakeRoutingPort();
		port.locateHandler = (points) =>
			points.map((p, i) => ({ edges: i === 0 ? [{ coordinate: [p.lon, p.lat], distanceM: 5, reach: 50 }] : [] }));
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toEqual({ code: "no_candidates_routable" });
		expect(port.calls).not.toContain("route");
	});

	it("fails with no_candidates_routable after one isochrone when nothing routes anywhere", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = () => null;
		const outcome = await runGeneration(LOOP, INACTIVE_ANCHORS, port);
		expect(outcome.failure).toEqual({ code: "no_candidates_routable" });
		expect(port.calls.filter((c) => c === "isochrone")).toHaveLength(1);
		expect(port.calls).not.toContain("trace");
	});

	describe("surface wave", () => {
		const UNPAVED: GenerationInput = { ...LOOP, surfacePreference: "unpaved" };

		it("probes adjacent bearings with a second locate when a strict preference is poorly met", async () => {
			const port = new FakeRoutingPort();
			const outcome = await runGeneration(UNPAVED, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toBeNull();
			expect(outcome.tactics).toEqual(["fan", "surface-wave"]);
			expect(port.calls.filter((c) => c === "locate")).toHaveLength(2);
		});

		it("is skipped when the preference is already well met", async () => {
			const port = new FakeRoutingPort();
			port.traceHandler = (n) =>
				new FakeRoutingPort().traceHandler(n).map((e) => ({ ...e, surface: "unpaved" as const }));
			const outcome = await runGeneration(UNPAVED, INACTIVE_ANCHORS, port);
			expect(outcome.tactics).toEqual(["fan"]);
			expect(port.calls.filter((c) => c === "locate")).toHaveLength(1);
		});

		it("never runs for the mixed preference", async () => {
			const port = new FakeRoutingPort();
			await runGeneration(LOOP, INACTIVE_ANCHORS, port);
			expect(port.calls.filter((c) => c === "locate")).toHaveLength(1);
		});

		// Traces cross a contiguous gravel run ~4.5km east of the start (edges
		// 8-11 of a straight line of 0.5km edges); the anchored wave routes a
		// candidate through that run's middle.
		const shapePoints: Coordinate[] = Array.from({ length: 25 }, (_, i) => destinationPoint(GHENT, 90, i * 0.5));
		const gravelRunTrace = (n: number): CandidateEdge[] =>
			Array.from({ length: 24 }, (_, i) => ({
				wayId: n * 1000 + i,
				surface: i >= 8 && i <= 11 ? "gravel" : "paved",
				lengthKm: 30 / 24,
				beginHeadingDeg: (i * 15) % 360,
				endHeadingDeg: (i * 15 + 10) % 360,
				midpoint: shapePoints[i],
			}));
		const isRunMidpoint = (vias: Coordinate[]) =>
			vias.length === 1 && haversineDistance(vias[0], shapePoints[9]) < 0.01;

		it("routes a surface-anchored candidate from traced gravel runs, without a second locate", async () => {
			const port = new FakeRoutingPort();
			const routed: Coordinate[][] = [];
			port.traceHandler = gravelRunTrace;
			const original = port.routeHandler;
			port.routeHandler = (start, vias, n, end) => {
				routed.push(vias);
				return original(start, vias, n, end);
			};
			const outcome = await runGeneration(UNPAVED, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toBeNull();
			expect(port.calls.filter((c) => c === "locate")).toHaveLength(1);
			expect(routed.some(isRunMidpoint)).toBe(true);
		});

		it("keeps the fan's candidates when a busy engine sheds the anchored candidate", async () => {
			const port = new FakeRoutingPort();
			let anchoredCalls = 0;
			port.traceHandler = gravelRunTrace;
			port.routeHandler = (start, vias) => {
				if (isRunMidpoint(vias)) {
					anchoredCalls++;
					return busy();
				}
				return [circleLeg(start, 30)];
			};
			const outcome = await runGeneration(UNPAVED, INACTIVE_ANCHORS, port);
			expect(anchoredCalls).toBeGreaterThan(0);
			expect(outcome.failure).toBeNull();
			expect(outcome.candidates.length).toBeGreaterThan(0);
		});
	});

	describe("a-to-b", () => {
		const END = destinationPoint(GHENT, 90, 15);
		const ATOB: GenerationInput = { ...LOOP, end: END, targetDistanceKm: 35 };

		// Route start → vias → end as straight legs at road circuity 1.3,
		// densified so downstream geometry checks have enough points.
		const corridorPort = () => {
			const port = new FakeRoutingPort();
			port.routeHandler = (start, vias, _n, end) => {
				const points = [start, ...vias, end];
				const geometry: Coordinate[] = [];
				let crowKm = 0;
				for (let i = 0; i < points.length - 1; i++) {
					crowKm += haversineDistance(points[i], points[i + 1]);
					for (let step = 0; step < 5; step++) {
						geometry.push([
							points[i][0] + ((points[i + 1][0] - points[i][0]) * step) / 5,
							points[i][1] + ((points[i + 1][1] - points[i][1]) * step) / 5,
						]);
					}
				}
				geometry.push(points[points.length - 1]);
				const lengthKm = crowKm * 1.3;
				return [{ shape: encodePolyline6(geometry), lengthKm, timeS: lengthKm * 180 }];
			};
			port.traceHandler = (n) => new FakeRoutingPort().traceHandler(n).map((e) => ({ ...e, lengthKm: 35 / 24 }));
			return port;
		};

		it("routes to the end and stretches the corridor to within ±10% of the target", async () => {
			const port = corridorPort();
			const outcome = await runGeneration(ATOB, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toBeNull();
			const best = outcome.candidates[0];
			expect(Math.abs(best.distanceKm - 35) / 35).toBeLessThanOrEqual(0.1);
			expect(decodePolyline6(best.shape).at(-1)?.[0]).toBeCloseTo(END[0], 5);
		});

		it("offers detours, not only the direct baseline", async () => {
			const outcome = await runGeneration(ATOB, INACTIVE_ANCHORS, corridorPort());
			expect(Math.max(...outcome.candidates.map((c) => c.plan.viaPoints.length))).toBeGreaterThanOrEqual(1);
		});

		it("fails with end_not_routable when the end has no edges", async () => {
			const port = corridorPort();
			port.locateHandler = (points) =>
				points.map((p, i) =>
					i === 1 ? { edges: [] } : { edges: [{ coordinate: [p.lon, p.lat], distanceM: 5, reach: 50 }] },
				);
			const outcome = await runGeneration(ATOB, INACTIVE_ANCHORS, port);
			expect(outcome.failure).toEqual({ code: "end_not_routable" });
		});
	});
});
