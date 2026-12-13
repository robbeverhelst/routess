import type { Coordinate } from "../types";
import { downsampleCoordinates } from "./geospatial";
import { encodePolyline5 } from "./polyline";

// Overlay colors for Mapbox Static previews (hex without '#', per the Static
// Images API path syntax). Exported so screenshot pipelines stay in sync.
export const STATIC_PREVIEW_COLORS = {
	route: "7d62ff",
	start: "22c55e",
	end: "ef4444",
} as const;

const ROUTE_COLOR = STATIC_PREVIEW_COLORS.route;
const START_COLOR = STATIC_PREVIEW_COLORS.start;
const END_COLOR = STATIC_PREVIEW_COLORS.end;

export type StaticPreviewMapStyle = "streets" | "outdoors" | "satellite";

function getStaticStyleId(mapStyle: StaticPreviewMapStyle): string {
	switch (mapStyle) {
		case "streets":
			return "streets-v12";
		case "satellite":
			return "satellite-streets-v12";
		default:
			return "outdoors-v12";
	}
}

export interface StaticPreviewOptions {
	token: string;
	width: number;
	height: number;
	mapStyle?: StaticPreviewMapStyle;
	maxPoints?: number;
	strokeWidth?: number;
	showPins?: boolean;
	padding?: number;
	retina?: boolean;
}

export function buildMapboxStaticPreviewUrl(points: Coordinate[], options: StaticPreviewOptions): string | null {
	const {
		token,
		width,
		height,
		mapStyle = "outdoors",
		maxPoints = 100,
		strokeWidth = 4,
		showPins = true,
		padding = 24,
		retina = true,
	} = options;
	if (!token || points.length === 0) return null;

	const sampled = downsampleCoordinates(points, maxPoints);
	const overlays: string[] = [];

	if (sampled.length >= 2) {
		const encoded = encodeURIComponent(encodePolyline5(sampled));
		overlays.push(`path-${strokeWidth}+${ROUTE_COLOR}-1(${encoded})`);
	}

	if (showPins) {
		const fmt = (n: number) => n.toFixed(5);
		const [startLng, startLat] = sampled[0];
		overlays.push(`pin-s+${START_COLOR}(${fmt(startLng)},${fmt(startLat)})`);
		if (sampled.length >= 2) {
			const [endLng, endLat] = sampled[sampled.length - 1];
			overlays.push(`pin-s+${END_COLOR}(${fmt(endLng)},${fmt(endLat)})`);
		}
	}

	const styleId = getStaticStyleId(mapStyle);
	const retinaSuffix = retina ? "@2x" : "";
	return `https://api.mapbox.com/styles/v1/mapbox/${styleId}/static/${overlays.join(
		",",
	)}/auto/${width}x${height}${retinaSuffix}?access_token=${token}&padding=${padding}`;
}
