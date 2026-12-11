import type { Route } from "../../../src/entities/route.entity";
import { routeToGpx } from "../../../src/users/data-export.service";

// The data export's GPX writer before it moved onto core's buildRouteGpx,
// kept verbatim as the reference the shared writer is compared against.
const escapeXml = (value: string): string =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");

function previousRouteToGpx(route: Route): string {
	const waypoints = Array.isArray(route.waypoints) ? route.waypoints : [];
	const trkpts = Array.isArray(route.geometry) ? route.geometry : [];
	let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
	xml += `<gpx version="1.1" creator="Routess" xmlns="http://www.topografix.com/GPX/1/1" xmlns:routess="https://routess.app/gpx/1">\n`;
	xml += `  <metadata>\n`;
	xml += `    <name>${escapeXml(route.name)}</name>\n`;
	xml += `    <time>${route.createdAt.toISOString()}</time>\n`;
	xml += `  </metadata>\n`;
	if (waypoints.length > 0) {
		xml += `  <rte>\n    <name>${escapeXml(route.name)}</name>\n`;
		for (const wp of waypoints) {
			xml += `    <rtept lat="${wp.coord[1]}" lon="${wp.coord[0]}">\n`;
			if (wp.name) xml += `      <name>${escapeXml(wp.name)}</name>\n`;
			xml += `      <extensions>\n`;
			xml += `        <routess:type>${wp.type}</routess:type>\n`;
			xml += `      </extensions>\n`;
			xml += `    </rtept>\n`;
		}
		xml += `  </rte>\n`;
	}
	if (trkpts.length > 0) {
		xml += `  <trk>\n    <name>${escapeXml(route.name)}</name>\n    <trkseg>\n`;
		for (const [lon, lat] of trkpts) {
			xml += `      <trkpt lat="${lat}" lon="${lon}"></trkpt>\n`;
		}
		xml += `    </trkseg>\n  </trk>\n`;
	}
	xml += `</gpx>\n`;
	return xml;
}

// Two of the three intended differences (the third, the name, is below): the shared writer's <gpx> element also
// declares xsi:schemaLocation, and the file has no trailing newline.
const SCHEMA_ATTRS =
	' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd"';
const asPrevious = (gpx: string) => `${gpx.replace(SCHEMA_ATTRS, "")}\n`;

const route = (overrides: Partial<Route>): Route =>
	({
		name: `Fish & chips <"d'or">`,
		createdAt: new Date("2026-04-02T08:09:10Z"),
		waypoints: [
			{ coord: [4.4, 51.2], type: "routed", name: "Start & go" },
			{ coord: [4.5, 51.3], type: "direct" },
		],
		geometry: [
			[4.4, 51.2],
			[4.45, 51.25],
			[4.5, 51.3],
		],
		...overrides,
	}) as unknown as Route;

describe("data export GPX", () => {
	it.each([
		["waypoints and geometry", {}],
		["waypoints only", { geometry: undefined }],
		["geometry only", { waypoints: [] }],
		["neither", { waypoints: [], geometry: [] }],
		["a non-array JSON value", { waypoints: {} as never, geometry: null as never }],
	])("matches the previous writer apart from the schema attributes: %s", (_label, overrides) => {
		const r = route(overrides as Partial<Route>);
		expect(asPrevious(routeToGpx(r))).toBe(previousRouteToGpx(r));
	});

	// Third intended difference: like the download, the name is trimmed and an
	// empty one reads "Exported Route".
	it("trims the name, and names an unnamed Route", () => {
		expect(routeToGpx(route({ name: "  Loop  " }))).toContain("<name>Loop</name>");
		expect(routeToGpx(route({ name: "" }))).toContain("<name>Exported Route</name>");
	});

	it("stamps the Route's creation time, so re-exporting is stable", () => {
		expect(routeToGpx(route({}))).toContain("<time>2026-04-02T08:09:10.000Z</time>");
	});
});
