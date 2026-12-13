import { createHash } from "node:crypto";

import { routeBoundingBox, type SeedAdapter, type SeedRoute } from "@routess/core";

// The decisions behind a SeedSource refresh (ADR 0035), pure: which feeds a
// source reads, when it is next due, and how a fresh batch of SeedRoutes
// reconciles against the stored ExternalRoutes. ExternalRoutesService does
// the I/O around them.

const DAY_MS = 86_400_000;

export interface SeedFeed {
	url: string;
	label?: string;
}

// Multi-feed sources (per-route downloads) carry their URLs in the adapter
// metadata; single-feed sources use the row's feedUrl, which an operator may
// override. No feeds means a manual source, never refreshed automatically.
export function seedFeeds(source: { feedUrl?: string }, adapter: SeedAdapter | undefined): SeedFeed[] {
	if (adapter?.meta.feedUrls?.length) return adapter.meta.feedUrls;
	return source.feedUrl ? [{ url: source.feedUrl, label: undefined }] : [];
}

// When the source is next due: its last refresh plus its interval. Null when
// it has never been refreshed, which makes it due now.
export function nextRefreshDue(source: { lastRefreshedAt?: Date; refreshIntervalDays: number }): Date | null {
	return source.lastRefreshedAt
		? new Date(source.lastRefreshedAt.getTime() + source.refreshIntervalDays * DAY_MS)
		: null;
}

export function isRefreshDue(
	source: { lastRefreshedAt?: Date; refreshIntervalDays: number },
	now: number = Date.now(),
): boolean {
	return now >= (nextRefreshDue(source)?.getTime() ?? 0);
}

// Clamp wire-size fields; open-data names occasionally run long.
export function clampSeed(seed: SeedRoute): SeedRoute {
	return { ...seed, name: seed.name.slice(0, 255), description: seed.description?.slice(0, 2000) };
}

// What a change to a record means: the fields the ExternalRoute shows.
// sourceUpdatedAt is not part of it, so a bare re-stamp is "unchanged".
export function seedContentHash(seed: SeedRoute): string {
	const h = createHash("sha256");
	h.update(
		JSON.stringify({
			name: seed.name,
			description: seed.description ?? "",
			activity: seed.activity ?? "",
			tags: seed.tags ?? [],
			distance: seed.distance ?? null,
			geometry: seed.geometry,
		}),
	);
	return h.digest("hex");
}

// The ExternalRoute columns a seed writes, on insert and on update alike.
export function seedRouteFields(seed: SeedRoute, hash: string) {
	const box = routeBoundingBox(seed.geometry);
	return {
		name: seed.name,
		description: seed.description,
		activity: seed.activity,
		tags: seed.tags ?? [],
		geometry: seed.geometry,
		distance: seed.distance,
		bboxMinLat: box?.minLat,
		bboxMaxLat: box?.maxLat,
		bboxMinLng: box?.minLng,
		bboxMaxLng: box?.maxLng,
		contentHash: hash,
	};
}

// A stored ExternalRoute, soft-deleted ones included.
export interface StoredSeedRow {
	sourceRecordId: string;
	contentHash: string;
	deletedAt?: Date | null;
}

export interface SeedUpsertPlan<Row extends StoredSeedRow> {
	// New records, in feed order.
	inserts: Array<{ seed: SeedRoute; hash: string }>;
	// Changed records and returning (soft-deleted) ones, revived.
	updates: Array<{ row: Row; seed: SeedRoute; hash: string }>;
	unchanged: number;
	// Live rows whose record vanished from the feed: soft-delete them.
	removals: Row[];
}

// Idempotent reconciliation keyed on sourceRecordId: insert new, update
// changed (by content hash), revive soft-deleted, remove what vanished.
// Seeds are clamped first; an in-batch duplicate keeps its first occurrence
// (multi-feed inputs can repeat a record id).
export function planSeedUpsert<Row extends StoredSeedRow>(existing: Row[], seeds: SeedRoute[]): SeedUpsertPlan<Row> {
	const byRecordId = new Map(existing.map((r) => [r.sourceRecordId, r]));
	const seen = new Set<string>();
	const plan: SeedUpsertPlan<Row> = { inserts: [], updates: [], unchanged: 0, removals: [] };
	for (const rawSeed of seeds) {
		const seed = clampSeed(rawSeed);
		if (seen.has(seed.sourceRecordId)) continue;
		seen.add(seed.sourceRecordId);
		const hash = seedContentHash(seed);
		const row = byRecordId.get(seed.sourceRecordId);
		if (!row) {
			plan.inserts.push({ seed, hash });
		} else if (row.contentHash === hash && row.deletedAt == null) {
			plan.unchanged++;
		} else {
			plan.updates.push({ row, seed, hash });
		}
	}
	plan.removals = existing.filter((r) => !seen.has(r.sourceRecordId) && r.deletedAt == null);
	return plan;
}
