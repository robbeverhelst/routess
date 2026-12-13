import { describe, expect, it } from "bun:test";

import type { Coordinate } from "../types";
import { encodePolyline6 } from "../utils";
import { destinationPoint, planCandidate, VIA_POINT_COUNT } from "./fan";
import {
	type AnchorContext,
	candidateLifecycle,
	INACTIVE_ANCHORS,
	type LifecycleContext,
	type RouteLeg,
	type RoutingPort,
	stitchLegs,
} from "./lifecycle";
import { detectSpurVias } from "./spur";
import type { CandidateEdge, CandidatePlan } from "./types";

const GHENT: Coordinate = [3.7174, 51.0543];

function circle(radiusKm: number): Coordinate[] {
	const points: Coordinate[] = [];
	for (let deg = 0; deg <= 360; deg += 1) points.push(destinationPoint(GHENT, deg, radiusKm));
	return points;
}

/** A clean loop: every way traversed once. */
function cleanEdges(totalKm: number, wayBase = 100): CandidateEdge[] {
	return Array.from({ length: 24 }, (_, i) => ({
		wayId: wayBase + i,
		lengthKm: totalKm / 24,
		surface: "paved",
		beginHeadingDeg: (i * 15) % 360,
		endHeadingDeg: (i * 15 + 10) % 360,
	}));
}

/** An out-and-back: one way ridden there and back, Overlap ~1. */
function outAndBackEdges(totalKm: number): CandidateEdge[] {
	return [
		{ wayId: 1, lengthKm: totalKm / 2, surface: "paved", beginHeadingDeg: 90, endHeadingDeg: 90 },
		{ wayId: 1, lengthKm: totalKm / 2, surface: "paved", beginHeadingDeg: 270, endHeadingDeg: 270 },
	];
}

interface RouteCall {
	start: Coordinate;
	vias: Coordinate[];
	end: Coordinate;
}

// The routing port in memory: each test scripts what route and trace answer.
class FakeRoutingPort implements RoutingPort {
	routes: RouteCall[] = [];
	traces: string[] = [];
	routeHandler: (call: RouteCall, n: number) => RouteLeg[] | null = () => [circleLeg(30 / (2 * Math.PI), 30)];
	traceHandler: (shape: string, n: number) => CandidateEdge[] = () => cleanEdges(30);

	route(start: Coordinate, vias: Coordinate[], end: Coordinate): Promise<RouteLeg[] | null> {
		const call = { start, vias, end };
		this.routes.push(call);
		return Promise.resolve(this.routeHandler(call, this.routes.length));
	}

	traceEdges(shape: string): Promise<CandidateEdge[]> {
		this.traces.push(shape);
		return Promise.resolve(this.traceHandler(shape, this.traces.length));
	}
}

function circleLeg(radiusKm: number, lengthKm: number): RouteLeg {
	return { shape: encodePolyline6(circle(radiusKm)), lengthKm, timeS: lengthKm * 180 };
}

const ctx = (extra: Partial<LifecycleContext> = {}): LifecycleContext => ({
	start: GHENT,
	targetDistanceKm: 30,
	surfacePreference: "mixed",
	anchors: INACTIVE_ANCHORS,
	refineDistance: true,
	...extra,
});

describe("stitchLegs", () => {
	it("joins legs without duplicating the shared point and sums distance and time", () => {
		const a = [GHENT, destinationPoint(GHENT, 0, 1), destinationPoint(GHENT, 0, 2)];
		const b = [a[2], destinationPoint(GHENT, 90, 2), destinationPoint(GHENT, 180, 1)];
		const path = stitchLegs([
			{ shape: encodePolyline6(a), lengthKm: 2, timeS: 400 },
			{ shape: encodePolyline6(b), lengthKm: 3, timeS: 600 },
		]);
		expect(path?.geometry).toHaveLength(5);
		expect(path?.distanceKm).toBe(5);
		expect(path?.durationSeconds).toBe(1000);
	});

	it("keeps a single leg's shape verbatim and rejects a path under four points", () => {
		const leg = circleLeg(1, 6);
		expect(stitchLegs([leg])?.shape).toBe(leg.shape as string);
		expect(stitchLegs([{ shape: encodePolyline6([GHENT, GHENT]), lengthKm: 0, timeS: 0 }])).toBeNull();
	});
});

describe("candidateLifecycle", () => {
	const plan = planCandidate(GHENT, 90, 30);

	it("yields no candidate, not a throw, when the engine finds no path", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = () => null;
		expect(await candidateLifecycle(plan, port, ctx())).toBeNull();
		expect(port.traces).toHaveLength(0);
	});

	it("routes a loop start → vias → start and an a-to-b to its end", async () => {
		const port = new FakeRoutingPort();
		await candidateLifecycle(plan, port, ctx());
		expect(port.routes[0]).toEqual({ start: GHENT, vias: plan.viaPoints, end: GHENT });

		const end = destinationPoint(GHENT, 90, 10);
		const atob = new FakeRoutingPort();
		await candidateLifecycle(plan, atob, ctx({ end, refineDistance: false }));
		expect(atob.routes[0].end).toEqual(end);
	});

	it("routes and traces once when the first route is on target and clean", async () => {
		const port = new FakeRoutingPort();
		const candidate = await candidateLifecycle(plan, port, ctx());
		expect(port.routes).toHaveLength(1);
		expect(port.traces).toHaveLength(1);
		expect(candidate?.distanceKm).toBe(30);
		expect(candidate?.plan).toBe(plan);
		expect(candidate?.metersByBucket.paved).toBeCloseTo(30000, 6);
		expect(candidate?.lowQuality).toBe(false);
	});

	it("keeps the refined plan when its route lands closer to the target", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = (_, n) => [n === 1 ? circleLeg(10, 60) : circleLeg(5, 31)];
		const candidate = await candidateLifecycle(plan, port, ctx());
		expect(port.routes).toHaveLength(2);
		expect(port.traces).toHaveLength(1);
		expect(candidate?.distanceKm).toBe(31);
		expect(candidate?.plan).not.toBe(plan);
		expect(candidate?.plan.bearingDeg).toBe(plan.bearingDeg);
	});

	it("discards the refined plan when its route misses the target by more", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = (_, n) => [n === 1 ? circleLeg(10, 60) : circleLeg(20, 90)];
		const candidate = await candidateLifecycle(plan, port, ctx());
		expect(port.routes).toHaveLength(2);
		expect(candidate?.distanceKm).toBe(60);
		expect(candidate?.plan).toBe(plan);
	});

	it("discards the refined plan when it does not route at all", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = (_, n) => (n === 1 ? [circleLeg(10, 60)] : null);
		const candidate = await candidateLifecycle(plan, port, ctx());
		expect(candidate?.plan).toBe(plan);
	});

	it("does not refine when refinement is off", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = () => [circleLeg(10, 60)];
		await candidateLifecycle(plan, port, ctx({ refineDistance: false }));
		expect(port.routes).toHaveLength(1);
	});

	it("re-applies the anchors stage to the refined ring, must-pass anchor included", async () => {
		const landmark = { coordinate: destinationPoint(GHENT, 90, 3), name: "Kasteel", required: true };
		const anchors: AnchorContext = { pool: [], required: [landmark], snapRadiusKm: 1, networkFitMode: null };
		const anchored: CandidatePlan = {
			...plan,
			viaPoints: [...plan.viaPoints, landmark.coordinate],
			viaAnchors: [...plan.viaPoints.map(() => undefined), landmark],
		};
		const port = new FakeRoutingPort();
		port.routeHandler = (_, n) => [n === 1 ? circleLeg(10, 60) : circleLeg(5, 31)];

		const candidate = await candidateLifecycle(anchored, port, ctx({ anchors }));

		// Rebuilt with the geometric via count, then the landmark injected again.
		expect(port.routes[1].vias).toHaveLength(VIA_POINT_COUNT + 1);
		expect(port.routes[1].vias).toContainEqual(landmark.coordinate);
		expect(candidate?.plan.viaAnchors).toContainEqual(landmark);
	});

	describe("spur repair", () => {
		// A 2km-radius loop (~12.6km) with a 0.5km out-and-back spur at 90°
		// whose tip holds the first via.
		const loop = circle(2);
		const junction = loop[90];
		const out = Array.from({ length: 10 }, (_, s) => destinationPoint(junction, 45, (0.5 * (s + 1)) / 10));
		const spurred = [...loop.slice(0, 91), ...out, ...[...out].reverse().slice(1), junction, ...loop.slice(91)];
		const tip = out[out.length - 1];
		const spurPlan: CandidatePlan = { bearingDeg: 90, viaPoints: [tip, loop[180], loop[270]] };
		const spurLeg: RouteLeg = { shape: encodePolyline6(spurred), lengthKm: 13.6, timeS: 2400 };
		const cleanLeg: RouteLeg = { shape: encodePolyline6(loop), lengthKm: 12.6, timeS: 2300 };
		const spurCtx = ctx({ targetDistanceKm: 12.6, refineDistance: false });

		it("the fixture pinches at the first via", () => {
			expect(detectSpurVias(spurred, spurPlan.viaPoints, 12.6).map((r) => r.viaIndex)).toEqual([0]);
		});

		it("keeps the repaired route when it scores higher", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = (_, n) => [n === 1 ? spurLeg : cleanLeg];
			port.traceHandler = (_, n) => (n === 1 ? outAndBackEdges(13.6) : cleanEdges(12.6));

			const candidate = await candidateLifecycle(spurPlan, port, spurCtx);

			expect(port.routes).toHaveLength(2);
			expect(port.routes[1].vias[0]).not.toEqual(tip);
			expect(port.routes[1].vias.slice(1)).toEqual(spurPlan.viaPoints.slice(1));
			expect(candidate?.plan.viaPoints).toEqual(port.routes[1].vias);
			expect(candidate?.score.overlap).toBe(0);
		});

		it("keeps the original route when the repair scores lower", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = (_, n) => [n === 1 ? spurLeg : cleanLeg];
			port.traceHandler = (_, n) => (n === 1 ? cleanEdges(13.6) : outAndBackEdges(12.6));

			const candidate = await candidateLifecycle(spurPlan, port, spurCtx);

			expect(port.routes).toHaveLength(2);
			expect(candidate?.plan).toBe(spurPlan);
		});

		it("keeps the original route when the repaired plan does not route", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = (_, n) => (n === 1 ? [spurLeg] : null);
			const candidate = await candidateLifecycle(spurPlan, port, spurCtx);
			expect(port.traces).toHaveLength(1);
			expect(candidate?.plan).toBe(spurPlan);
		});

		it("never moves a must-pass via, and drops the ref of a moved pool via", async () => {
			const port = new FakeRoutingPort();
			port.routeHandler = () => [spurLeg];
			const mustPass: CandidatePlan = {
				...spurPlan,
				viaAnchors: [{ coordinate: tip, required: true }, undefined, undefined],
			};
			await candidateLifecycle(mustPass, port, spurCtx);
			expect(port.routes).toHaveLength(1);

			const pooled = new FakeRoutingPort();
			pooled.routeHandler = (_, n) => [n === 1 ? spurLeg : cleanLeg];
			pooled.traceHandler = (_, n) => (n === 1 ? outAndBackEdges(13.6) : cleanEdges(12.6));
			const poolPlan: CandidatePlan = {
				...spurPlan,
				viaAnchors: [{ coordinate: tip, ref: "12" }, { coordinate: loop[180], ref: "13" }, undefined],
			};
			const candidate = await candidateLifecycle(poolPlan, pooled, spurCtx);
			expect(candidate?.plan.viaAnchors?.[0]).toBeUndefined();
			expect(candidate?.plan.viaAnchors?.[1]?.ref).toBe("13");
		});
	});

	it("lets a port error propagate for the tactic to handle", async () => {
		const port = new FakeRoutingPort();
		port.routeHandler = () => {
			throw new Error("busy");
		};
		await expect(candidateLifecycle(plan, port, ctx())).rejects.toThrow("busy");
	});

	it("scores NetworkFit only when knooppunt mode is active", async () => {
		const port = new FakeRoutingPort();
		port.traceHandler = () => cleanEdges(30).map((edge, i) => ({ ...edge, onBikeNetwork: i % 2 === 0 }));
		const off = await candidateLifecycle(plan, port, ctx());
		expect(off?.score.networkFit).toBeUndefined();
		const bike = await candidateLifecycle(
			plan,
			port,
			ctx({ anchors: { ...INACTIVE_ANCHORS, networkFitMode: "bike-edges" } }),
		);
		expect(bike?.score.networkFit).toBeCloseTo(0.5, 6);
	});
});
