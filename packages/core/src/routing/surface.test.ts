import { describe, expect, it } from "bun:test";

import {
	bucketMatchesPreference,
	bucketSurfaceType,
	isSurfaceMismatch,
	SURFACE_MISMATCH_THRESHOLDS,
	surfaceComposition,
	surfaceCompositionFromEdges,
	surfaceMismatchFraction,
} from "./surface";
import type { SurfaceBucket } from "./types";

describe("bucketSurfaceType", () => {
	it("maps paved bucket to paved type", () => {
		expect(bucketSurfaceType("paved")).toBe("paved");
	});
	it("maps compacted bucket to mixed type", () => {
		expect(bucketSurfaceType("compacted")).toBe("mixed");
	});
	it("maps unpaved bucket to unpaved type", () => {
		expect(bucketSurfaceType("unpaved")).toBe("unpaved");
	});
	it("maps path bucket to unpaved type", () => {
		expect(bucketSurfaceType("path")).toBe("unpaved");
	});
});

describe("bucketMatchesPreference", () => {
	it("matches paved bucket against paved pref", () => {
		expect(bucketMatchesPreference("paved", "paved")).toBe(true);
	});
	it("rejects compacted bucket against paved pref", () => {
		expect(bucketMatchesPreference("compacted", "paved")).toBe(false);
	});
	it("rejects unpaved bucket against paved pref", () => {
		expect(bucketMatchesPreference("unpaved", "paved")).toBe(false);
	});
	it("rejects path bucket against paved pref", () => {
		expect(bucketMatchesPreference("path", "paved")).toBe(false);
	});
	it("matches unpaved bucket against unpaved pref", () => {
		expect(bucketMatchesPreference("unpaved", "unpaved")).toBe(true);
	});
	it("matches path bucket against unpaved pref (path counts as unpaved)", () => {
		expect(bucketMatchesPreference("path", "unpaved")).toBe(true);
	});
	it("matches compacted bucket against unpaved pref (compacted gravel is unpaved riding)", () => {
		expect(bucketMatchesPreference("compacted", "unpaved")).toBe(true);
	});
	it("rejects paved bucket against unpaved pref", () => {
		expect(bucketMatchesPreference("paved", "unpaved")).toBe(false);
	});
	it("treats mixed pref as permissive — matches all buckets", () => {
		expect(bucketMatchesPreference("paved", "mixed")).toBe(true);
		expect(bucketMatchesPreference("compacted", "mixed")).toBe(true);
		expect(bucketMatchesPreference("unpaved", "mixed")).toBe(true);
		expect(bucketMatchesPreference("path", "mixed")).toBe(true);
	});
});

describe("surfaceMismatchFraction", () => {
	const zero: Record<SurfaceBucket, number> = { paved: 0, compacted: 0, unpaved: 0, path: 0 };

	it("returns 0 when total distance is 0", () => {
		expect(surfaceMismatchFraction(zero, "paved")).toBe(0);
	});

	it("returns 0 for mixed pref regardless of composition", () => {
		expect(surfaceMismatchFraction({ ...zero, paved: 100, unpaved: 100 }, "mixed")).toBe(0);
	});

	it("returns 0 for a fully-paved route under paved pref", () => {
		expect(surfaceMismatchFraction({ ...zero, paved: 1000 }, "paved")).toBe(0);
	});

	it("returns 0.2 for 20% unpaved under paved pref", () => {
		expect(surfaceMismatchFraction({ ...zero, paved: 800, unpaved: 200 }, "paved")).toBeCloseTo(0.2);
	});

	it("counts compacted as a violation of paved pref", () => {
		expect(surfaceMismatchFraction({ ...zero, paved: 700, compacted: 300 }, "paved")).toBeCloseTo(0.3);
	});

	it("counts path as a match for unpaved pref", () => {
		expect(surfaceMismatchFraction({ ...zero, unpaved: 500, path: 500 }, "unpaved")).toBe(0);
	});
});

describe("isSurfaceMismatch", () => {
	const zero: Record<SurfaceBucket, number> = { paved: 0, compacted: 0, unpaved: 0, path: 0 };

	it("is false at exactly the preference's threshold", () => {
		const violating = SURFACE_MISMATCH_THRESHOLDS.paved * 1000;
		const matching = 1000 - violating;
		expect(isSurfaceMismatch({ ...zero, paved: matching, unpaved: violating }, "paved")).toBe(false);
	});

	it("warns on a paved route with real gravel in it", () => {
		expect(isSurfaceMismatch({ ...zero, paved: 700, unpaved: 300 }, "paved")).toBe(true);
	});

	it("tolerates moderate gravel on a paved route", () => {
		expect(isSurfaceMismatch({ ...zero, paved: 900, unpaved: 100 }, "paved")).toBe(false);
	});

	it("tolerates the paved connectors gravel reality requires", () => {
		// Even ~70% tarmac is a normal unpaved-preferring walk in Flanders.
		expect(isSurfaceMismatch({ ...zero, paved: 500, unpaved: 500 }, "unpaved")).toBe(false);
		expect(isSurfaceMismatch({ ...zero, paved: 700, unpaved: 300 }, "unpaved")).toBe(false);
	});

	it("warns when an unpaved ride is essentially all tarmac", () => {
		expect(isSurfaceMismatch({ ...zero, paved: 800, unpaved: 200 }, "unpaved")).toBe(true);
	});

	it("is always false for mixed pref", () => {
		expect(isSurfaceMismatch({ ...zero, paved: 1, unpaved: 999 }, "mixed")).toBe(false);
	});
});

describe("surfaceComposition", () => {
	it("sums meters per bucket and merges adjacent same-bucket edges into one segment", () => {
		const composition = surfaceComposition(
			[
				{ surface: "paved", lengthKm: 0.5, beginShapeIndex: 0, endShapeIndex: 2 },
				{ surface: "paved", lengthKm: 0.25, beginShapeIndex: 2, endShapeIndex: 3 },
				{ surface: "unpaved", lengthKm: 1, beginShapeIndex: 3, endShapeIndex: 6 },
			],
			"shape",
		);

		expect(composition).toEqual({
			meters: { paved: 750, compacted: 0, unpaved: 1000, path: 0 },
			total: 1750,
			shape: "shape",
			segments: [
				{ surface: "paved", begin: 0, end: 3, distanceStartMeters: 0, distanceEndMeters: 750 },
				{ surface: "unpaved", begin: 3, end: 6, distanceStartMeters: 750, distanceEndMeters: 1750 },
			],
		});
	});

	it("is null without edges or without any length", () => {
		expect(surfaceComposition([])).toBeNull();
		expect(surfaceComposition([{ surface: "paved", beginShapeIndex: 0, endShapeIndex: 1 }])).toBeNull();
	});

	it("skips edges with no usable shape range in the segments but still counts their meters", () => {
		const composition = surfaceComposition([
			{ surface: "path", lengthKm: 1 },
			{ surface: "compacted", lengthKm: 1, beginShapeIndex: 4, endShapeIndex: 4 },
		]);
		expect(composition?.meters).toEqual({ paved: 0, compacted: 1000, unpaved: 0, path: 1000 });
		expect(composition?.segments).toEqual([]);
	});
});

describe("surfaceCompositionFromEdges", () => {
	it("classifies the proxy's surface strings, then composes exactly as surfaceComposition", () => {
		const wire = [
			{ surface: "paved_smooth", length: 0.5, begin_shape_index: 0, end_shape_index: 2 },
			{ surface: "gravel", length: 1, begin_shape_index: 2, end_shape_index: 5 },
			{ length: 0.2, begin_shape_index: 5, end_shape_index: 6 },
		];

		expect(surfaceCompositionFromEdges(wire, "s")).toEqual(
			surfaceComposition(
				[
					{ surface: "paved", lengthKm: 0.5, beginShapeIndex: 0, endShapeIndex: 2 },
					{ surface: "unpaved", lengthKm: 1, beginShapeIndex: 2, endShapeIndex: 5 },
					{ surface: "unpaved", lengthKm: 0.2, beginShapeIndex: 5, endShapeIndex: 6 },
				],
				"s",
			),
		);
	});

	it("is null for an empty or non-array edge list", () => {
		expect(surfaceCompositionFromEdges([])).toBeNull();
		expect(surfaceCompositionFromEdges(undefined as unknown as [])).toBeNull();
	});
});
