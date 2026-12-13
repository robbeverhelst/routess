import { describe, expect, it } from "bun:test";

import { buildRouteSlugId } from "@routess/core";

import { Route } from "../entities/route.entity";
import { hashUserId } from "../users/user.mapper";
import { toPublicRouteSummaryDto, toRouteResponseDto } from "./route.mapper";

// The mappers read the owner through wrap(user).toJSON(), which a managed
// entity provides. Without an EntityManager the owner is a plain object with
// its own toJSON, carrying fields (email) the public shape must drop.

const SALT = "test-salt";
// The Route's owner: the viewer whose shape carries every field
// (owner-only favourite and shareToken included, ADR 0027).
const OWNER = { id: 7 };

function owner() {
	const serialized = { id: 7, name: "Robbe", handle: "robbe", avatar: "https://a.test/7.png", email: "r@test.dev" };
	return { ...serialized, toJSON: () => serialized };
}

function makeRoute(fields: Partial<Route> = {}): Route {
	return Object.assign(new Route(), {
		id: 42,
		name: "Scheldt loop",
		description: "Along the river",
		activity: "cycle",
		visibility: "public",
		tags: ["gravel"],
		favourite: true,
		waypoints: [{ coord: [3.7, 51.05], type: "routed" }],
		geometry: [
			[3.7, 51.05],
			[3.8, 51.1],
		],
		distance: 12_000,
		duration: 2400,
		elevationGain: 40,
		startAddress: "Ghent",
		endAddress: "Ghent",
		placeCity: "Ghent",
		placeRegion: "Flanders",
		placeCountryCode: "BE",
		provenance: "valhalla",
		shareToken: "share-token",
		createdAt: new Date("2026-11-01T08:00:00Z"),
		updatedAt: new Date("2026-11-02T09:00:00Z"),
		publishedAt: new Date("2026-11-03T10:00:00Z"),
		user: owner(),
		...fields,
	} as Partial<Route>);
}

const PUBLIC_USER = {
	id: 7,
	name: "Robbe",
	handle: "robbe",
	avatar: "https://a.test/7.png",
	idHash: hashUserId(SALT, 7),
};

describe("toRouteResponseDto", () => {
	it("maps every response field for the owner, with the owner in the PII-free public shape", () => {
		const dto = toRouteResponseDto(makeRoute(), OWNER, SALT);

		expect(dto).toEqual({
			id: 42,
			name: "Scheldt loop",
			description: "Along the river",
			activity: "cycle",
			visibility: "public",
			tags: ["gravel"],
			favourite: true,
			waypoints: [{ coord: [3.7, 51.05], type: "routed" }],
			geometry: [
				[3.7, 51.05],
				[3.8, 51.1],
			],
			distance: 12_000,
			duration: 2400,
			elevationGain: 40,
			startAddress: "Ghent",
			endAddress: "Ghent",
			placeCity: "Ghent",
			placeRegion: "Flanders",
			placeCountryCode: "BE",
			routingPreferences: null,
			surfaceComposition: null,
			provenance: "valhalla",
			forkedFrom: null,
			shareToken: "share-token",
			user: PUBLIC_USER,
			createdAt: "2026-11-01T08:00:00.000Z",
			updatedAt: "2026-11-02T09:00:00.000Z",
		} as never);
		expect(dto.user).not.toHaveProperty("email");
	});

	it("reports a fork's source as forkedFrom with its license and attribution", () => {
		const dto = toRouteResponseDto(
			makeRoute({
				provenance: "external-fork",
				forkedFromExternalRouteId: 900,
				sourceLicense: "ODbL-1.0",
				sourceAttribution: "© OpenStreetMap contributors",
			}),
			OWNER,
			SALT,
		);

		expect(dto.provenance).toBe("external-fork");
		expect(dto.forkedFrom).toEqual({
			externalRouteId: 900,
			license: "ODbL-1.0",
			attribution: "© OpenStreetMap contributors",
		});
	});

	it("passes stored routing preferences and surface composition through untouched", () => {
		const routingPreferences = { surface: "paved" } as never;
		const surfaceComposition = { paved: 0.8, unpaved: 0.2 } as never;

		const dto = toRouteResponseDto(makeRoute({ routingPreferences, surfaceComposition }), OWNER, SALT);

		expect(dto.routingPreferences).toBe(routingPreferences);
		expect(dto.surfaceComposition).toBe(surfaceComposition);
	});
});

describe("toPublicRouteSummaryDto", () => {
	it("maps the summary fields and builds the id-form slugId", () => {
		const dto = toPublicRouteSummaryDto(makeRoute(), SALT, { includeGeometry: false });

		expect(dto).toEqual({
			id: 42,
			name: "Scheldt loop",
			distance: 12_000,
			updatedAt: "2026-11-02T09:00:00.000Z",
			slugId: buildRouteSlugId("Scheldt loop", 42),
			activity: "cycle",
			elevationGain: 40,
			tags: ["gravel"],
			publishedAt: "2026-11-03T10:00:00.000Z",
			placeCity: "Ghent",
			placeRegion: "Flanders",
			placeCountryCode: "BE",
			geometry: undefined,
			user: PUBLIC_USER,
		} as never);
		expect(dto.user).not.toHaveProperty("email");
	});

	it("turns a null elevationGain and a missing publishedAt into undefined", () => {
		const dto = toPublicRouteSummaryDto(makeRoute({ elevationGain: null, publishedAt: undefined }), SALT, {
			includeGeometry: false,
		});

		expect(dto.elevationGain).toBeUndefined();
		expect(dto.publishedAt).toBeUndefined();
	});

	it("includes geometry only when asked and present, downsampled to 80 points", () => {
		const long = Array.from({ length: 500 }, (_, i) => [3.7 + i * 0.001, 51 + i * 0.0005] as [number, number]);

		const withGeometry = toPublicRouteSummaryDto(makeRoute({ geometry: long }), SALT, { includeGeometry: true });
		expect(withGeometry.geometry?.length).toBeLessThanOrEqual(80);
		expect(withGeometry.geometry?.[0]).toEqual(long[0]);
		expect(withGeometry.geometry?.[withGeometry.geometry.length - 1]).toEqual(long[long.length - 1]);

		expect(toPublicRouteSummaryDto(makeRoute({ geometry: long }), SALT, { includeGeometry: false }).geometry).toBe(
			undefined,
		);
		expect(toPublicRouteSummaryDto(makeRoute({ geometry: [] }), SALT, { includeGeometry: true }).geometry).toBe(
			undefined,
		);
		expect(
			toPublicRouteSummaryDto(makeRoute({ geometry: undefined }), SALT, { includeGeometry: true }).geometry,
		).toBeUndefined();
	});

	it("keeps a short geometry as is", () => {
		const route = makeRoute();
		const dto = toPublicRouteSummaryDto(route, SALT, { includeGeometry: true });
		expect(dto.geometry).toEqual(route.geometry as [number, number][]);
	});
});
