import type { SeedAdapter, SeedRoute } from "@routess/core";
import { ExternalRoutesService } from "src/external-routes/external-routes.service";
import {
	clampSeed,
	isRefreshDue,
	nextRefreshDue,
	planSeedUpsert,
	seedContentHash,
	seedFeeds,
} from "src/external-routes/seed-reconcile";

const DAY = 86_400_000;

const seed = (id: string, overrides: Partial<SeedRoute> = {}): SeedRoute => ({
	sourceRecordId: id,
	name: `Route ${id}`,
	geometry: [
		[4.4, 51.2],
		[4.5, 51.3],
	],
	...overrides,
});

describe("seedFeeds", () => {
	const adapter = (feedUrls?: { url: string; label?: string }[]) => ({ meta: { feedUrls } }) as unknown as SeedAdapter;

	it("prefers the adapter's feed list, then the row's feedUrl, else none (manual)", () => {
		const multi = [{ url: "https://a/1", label: "one" }, { url: "https://a/2" }];
		expect(seedFeeds({ feedUrl: "https://row" }, adapter(multi))).toEqual(multi);
		expect(seedFeeds({ feedUrl: "https://row" }, adapter([]))).toEqual([{ url: "https://row", label: undefined }]);
		expect(seedFeeds({ feedUrl: "https://row" }, undefined)).toEqual([{ url: "https://row", label: undefined }]);
		expect(seedFeeds({}, adapter(undefined))).toEqual([]);
		expect(seedFeeds({ feedUrl: "" }, undefined)).toEqual([]);
	});
});

describe("refresh due date", () => {
	const last = new Date("2026-11-01T00:00:00Z");

	it("is the last refresh plus the interval, and null before the first", () => {
		expect(nextRefreshDue({ lastRefreshedAt: last, refreshIntervalDays: 7 })).toEqual(new Date("2026-11-08T00:00:00Z"));
		expect(nextRefreshDue({ refreshIntervalDays: 7 })).toBeNull();
	});

	it("is due from that instant on, and always when never refreshed", () => {
		const source = { lastRefreshedAt: last, refreshIntervalDays: 7 };
		expect(isRefreshDue(source, last.getTime() + 7 * DAY - 1)).toBe(false);
		expect(isRefreshDue(source, last.getTime() + 7 * DAY)).toBe(true);
		expect(isRefreshDue({ refreshIntervalDays: 7 }, 0)).toBe(true);
	});
});

describe("planSeedUpsert", () => {
	const row = (id: string, hashOf: SeedRoute | string, deletedAt?: Date) => ({
		sourceRecordId: id,
		contentHash: typeof hashOf === "string" ? hashOf : seedContentHash(clampSeed(hashOf)),
		deletedAt,
	});

	it("inserts new, updates changed, revives deleted, keeps unchanged, removes vanished", () => {
		const same = seed("same");
		const existing = [
			row("same", same),
			row("changed", "stale-hash"),
			row("revived", seed("revived"), new Date()),
			row("vanished", "h"),
			row("already-gone", "h", new Date()),
		];
		const plan = planSeedUpsert(existing, [seed("new"), same, seed("changed"), seed("revived"), seed("new")]);
		expect(plan.inserts.map((i) => i.seed.sourceRecordId)).toEqual(["new"]);
		expect(plan.updates.map((u) => u.row.sourceRecordId)).toEqual(["changed", "revived"]);
		expect(plan.updates[0].row).toBe(existing[1]);
		expect(plan.unchanged).toBe(1);
		expect(plan.removals).toEqual([existing[3]]);
	});

	it("clamps long names and descriptions before hashing; the first duplicate wins", () => {
		const plan = planSeedUpsert(
			[],
			[seed("a", { name: "n".repeat(300), description: "d".repeat(3000) }), seed("a", { name: "second" })],
		);
		expect(plan.inserts).toHaveLength(1);
		const [{ seed: clamped, hash }] = plan.inserts;
		expect(clamped.name).toHaveLength(255);
		expect(clamped.description).toHaveLength(2000);
		expect(hash).toBe(seedContentHash(clamped));
	});

	it("ignores sourceUpdatedAt in the content hash", () => {
		expect(seedContentHash(seed("a", { sourceUpdatedAt: "2026-01-01" }))).toBe(seedContentHash(seed("a")));
	});
});

// ExternalRoutesService.upsertSeedRoutes over in-memory repositories: what it
// creates, how it mutates stored rows, and the counts it reports. Written
// against the service before the reconciliation moved into seed-reconcile.ts.
describe("ExternalRoutesService.upsertSeedRoutes", () => {
	function harness(existing: Array<Record<string, unknown>>, status = "green") {
		const source = { id: 3, key: "src", status, lastRefreshedAt: undefined as Date | undefined };
		const persisted: unknown[] = [];
		let flushes = 0;
		const service = new ExternalRoutesService(
			{ find: async () => existing, create: (data: unknown) => ({ ...(data as object) }) } as never,
			{ findOneOrFail: async () => source } as never,
			{
				persist: (entity: unknown) => {
					persisted.push(entity);
				},
				flush: async () => {
					flushes++;
				},
			} as never,
		);
		return { service, source, persisted, flushes: () => flushes };
	}

	it("writes inserts, updates, revivals and removals, then stamps the source", async () => {
		const unchangedSeed = seed("same", { tags: ["x"], distance: 1000 });
		const existing = [
			{ sourceRecordId: "same", contentHash: seedContentHash(unchangedSeed), name: "keep" },
			{
				sourceRecordId: "changed",
				contentHash: "stale",
				name: "old",
				sourceUpdatedAt: new Date("2025-01-01T00:00:00Z"),
			},
			{
				sourceRecordId: "revived",
				contentHash: seedContentHash(seed("revived")),
				deletedAt: new Date("2026-01-01T00:00:00Z"),
				sourceUpdatedAt: new Date("2025-02-02T00:00:00Z"),
			},
			{ sourceRecordId: "vanished", contentHash: "h" },
		];
		const { service, source, persisted, flushes } = harness(existing);
		const before = Date.now();
		const result = await service.upsertSeedRoutes("src", [
			seed("new", { description: "d", activity: "hiking", sourceUpdatedAt: "2026-03-03T00:00:00Z" }),
			unchangedSeed,
			seed("changed", { name: "N".repeat(300), sourceUpdatedAt: "2026-04-04T00:00:00Z" }),
			seed("revived"),
		]);

		expect(result).toEqual({ inserted: 1, updated: 2, unchanged: 1, removed: 1 });
		expect(persisted).toEqual([
			{
				name: "Route new",
				description: "d",
				activity: "hiking",
				tags: [],
				geometry: seed("new").geometry,
				distance: undefined,
				bboxMinLat: 51.2,
				bboxMaxLat: 51.3,
				bboxMinLng: 4.4,
				bboxMaxLng: 4.5,
				source: 3,
				sourceRecordId: "new",
				sourceUpdatedAt: new Date("2026-03-03T00:00:00Z"),
				contentHash: seedContentHash(seed("new", { description: "d", activity: "hiking" })),
			},
		]);
		expect(existing[0]).toEqual({ sourceRecordId: "same", contentHash: seedContentHash(unchangedSeed), name: "keep" });
		expect(existing[1]).toMatchObject({
			name: "N".repeat(255),
			tags: [],
			sourceUpdatedAt: new Date("2026-04-04T00:00:00Z"),
			contentHash: seedContentHash(seed("changed", { name: "N".repeat(255) })),
			deletedAt: undefined,
			bboxMinLat: 51.2,
		});
		// A revival without a source timestamp keeps the stored one.
		expect(existing[2]).toMatchObject({ deletedAt: undefined, sourceUpdatedAt: new Date("2025-02-02T00:00:00Z") });
		expect((existing[3].deletedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
		expect(source.lastRefreshedAt?.getTime()).toBeGreaterThanOrEqual(before);
		expect(flushes()).toBe(1);
	});

	it("refuses a blocklisted source", async () => {
		const { service } = harness([], "red");
		await expect(service.upsertSeedRoutes("src", [seed("a")])).rejects.toThrow("blocklisted");
	});
});

describe("ExternalRoutesService refresh scheduling", () => {
	function withSource(source: Record<string, unknown>) {
		return new ExternalRoutesService(
			{ find: async () => [], count: async () => 0 } as never,
			{
				// The registry bootstrap (ensureSource) gets fresh rows; only our key finds the fixture.
				findOne: async ({ key }: { key: string }) => (key === source.key ? source : null),
				create: (data: unknown) => ({ ...(data as object) }),
				find: async () => [source],
				findOneOrFail: async () => source,
			} as never,
			{
				persist() {
					return this;
				},
				flush: async () => {},
			} as never,
		);
	}

	it("skips a manual source and a source that is not due; sourceStats projects the next sync", async () => {
		const last = new Date(Date.now() - DAY);
		const notDue = {
			key: "no-such-adapter",
			status: "green",
			feedUrl: "https://feed",
			lastRefreshedAt: last,
			refreshIntervalDays: 7,
		};
		const service = withSource(notDue);
		expect(await service.refreshDueSources(async () => "")).toEqual([
			{ source: "no-such-adapter", skipped: "not-due" },
		]);
		const [stats] = await service.sourceStats();
		expect(stats).toMatchObject({
			automatic: true,
			nextRefreshAt: new Date(last.getTime() + 7 * DAY).toISOString(),
		});

		const manual = { ...notDue, feedUrl: undefined };
		expect(await withSource(manual).refreshDueSources(async () => "")).toEqual([
			{ source: "no-such-adapter", skipped: "manual" },
		]);
		const [manualStats] = await withSource(manual).sourceStats();
		expect(manualStats).toMatchObject({ automatic: false, nextRefreshAt: null });

		// Due (never refreshed) but no adapter registered for the key.
		const due = { ...notDue, lastRefreshedAt: undefined };
		expect(await withSource(due).refreshDueSources(async () => "")).toEqual([
			{ source: "no-such-adapter", error: "no adapter registered" },
		]);
	});
});
