import type { Coordinate } from "../types";

function squaredDistance(a: Coordinate, b: Coordinate): number {
	return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
}

export interface NearestEndpoint {
	// Index into the candidate list; 0 when no candidate has an endpoint.
	index: number;
	// True when the candidate's last point is the nearer end, so it should be
	// walked backwards to continue from `tail`.
	reversed: boolean;
}

// The candidate whose first or last point lies nearest `tail`, by squared
// planar distance. Ties keep the earlier candidate, and its head before its
// last point. Empty candidates are skipped.
export function nearestEndpoint(tail: Coordinate, candidates: Coordinate[][]): NearestEndpoint {
	let index = 0;
	let bestDistance = Number.POSITIVE_INFINITY;
	let reversed = false;
	for (let i = 0; i < candidates.length; i++) {
		const candidate = candidates[i];
		const head = candidate?.[0];
		const last = candidate?.[candidate.length - 1];
		if (!head || !last) continue;
		const headDistance = squaredDistance(tail, head);
		const lastDistance = squaredDistance(tail, last);
		if (headDistance < bestDistance) {
			bestDistance = headDistance;
			index = i;
			reversed = false;
		}
		if (lastDistance < bestDistance) {
			bestDistance = lastDistance;
			index = i;
			reversed = true;
		}
	}
	return { index, reversed };
}

// Joins loose line pieces into one continuous path by greedy nearest-endpoint
// chaining, reversing pieces as needed. For feeds without node ids (OSM
// relation members, Brussels ICR segments); gaps between disconnected pieces
// stay as short jumps. O(n^2) over piece count, fine for feed-sized inputs.
export function stitchLooseSegments(pieces: Coordinate[][]): Coordinate[] {
	const unused = pieces.filter((p) => p.length >= 2);
	if (unused.length === 0) return [];
	const path = [...(unused.shift() as Coordinate[])];
	while (unused.length > 0) {
		const tail = path[path.length - 1] as Coordinate;
		const { index, reversed } = nearestEndpoint(tail, unused);
		const piece = unused.splice(index, 1)[0] as Coordinate[];
		const coords = reversed ? [...piece].reverse() : piece;
		const joint = coords[0] as Coordinate;
		path.push(...(tail[0] === joint[0] && tail[1] === joint[1] ? coords.slice(1) : coords));
	}
	return path;
}

export interface PathJumpStats {
	lengthMeters: number;
	jumpMeters: number;
	maxJumpMeters: number;
}

const METERS_PER_DEGREE = 111_320;

// Quantifies stitching damage: consecutive gaps above `thresholdMeters` are
// artificial connectors (no underlying way), summed so adapters can refuse
// routes that stitched badly. Equirectangular approx is plenty at gap scale.
export function pathJumpStats(path: Coordinate[], thresholdMeters = 150): PathJumpStats {
	let lengthMeters = 0;
	let jumpMeters = 0;
	let maxJumpMeters = 0;
	for (let i = 0; i < path.length - 1; i++) {
		const a = path[i] as Coordinate;
		const b = path[i + 1] as Coordinate;
		const dx = (a[0] - b[0]) * Math.cos((a[1] * Math.PI) / 180) * METERS_PER_DEGREE;
		const dy = (a[1] - b[1]) * METERS_PER_DEGREE;
		const step = Math.hypot(dx, dy);
		lengthMeters += step;
		if (step > thresholdMeters) {
			jumpMeters += step;
			maxJumpMeters = Math.max(maxJumpMeters, step);
		}
	}
	return { lengthMeters, jumpMeters, maxJumpMeters };
}
