import { describe, expect, it } from "bun:test";

import { parseGpxTracks } from "../seeding/gpx";
import { buildRouteGpx } from "./gpx";

describe("buildRouteGpx", () => {
	it("stamps the metadata time it is given, and now otherwise", () => {
		const fixed = buildRouteGpx({ name: "A", waypoints: [], time: new Date("2026-05-01T10:00:00Z") });
		expect(fixed).toContain("<time>2026-05-01T10:00:00.000Z</time>");

		const before = Date.now();
		const stamped = /<time>([^<]+)<\/time>/.exec(buildRouteGpx({ name: "A", waypoints: [] }))?.[1] ?? "";
		expect(Date.parse(stamped)).toBeGreaterThanOrEqual(before - 1000);
	});

	it("round-trips names with XML specials through core's reader", () => {
		const name = `Fish & chips <"d'or">`;
		const gpx = buildRouteGpx({
			name,
			waypoints: [
				{ coord: [4.4, 51.2], type: "routed" },
				{ coord: [4.5, 51.3], type: "direct" },
			],
			geometry: [
				[4.4, 51.2],
				[4.45, 51.25],
				[4.5, 51.3],
			],
		});
		const tracks = parseGpxTracks(gpx);
		expect(tracks.map((t) => t.name)).toEqual([name, name]);
		expect(tracks[1].points).toEqual([
			[4.4, 51.2],
			[4.45, 51.25],
			[4.5, 51.3],
		]);
	});
});
