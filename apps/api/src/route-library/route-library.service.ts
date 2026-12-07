import { EntityManager, type FilterQuery, type FindOptions } from "@mikro-orm/core";
import { Injectable } from "@nestjs/common";
import { INDEXABLE_MIN_DISTANCE_METERS, isRouteIndexable, type RouteActivity } from "@routess/core";

import { Route } from "../entities/route.entity";
import { PUBLIC_ROUTE_SQL, visibleTo } from "../routes/route-access";

// The Route read model: the reads other modules make over the "route" table,
// so they ask a question ("how many Routes has this owner saved?") instead of
// writing the query. Writes stay with RouteWriter and RoutesService (ADR
// 0011); single-Route access stays with the routes module (ADR 0027).
// test/unit/route-library/route-read-boundary.spec.ts keeps other modules
// from querying the table directly.

// Which of an owner's Routes a statistic covers:
// - library: every saved Route, any visibility (`/users/me`).
// - public: only the Routes a stranger sees on the Profile (CONTEXT.md
//   "Profile").
// Soft-deleted Routes count for neither.
export type OwnerStatsScope = "library" | "public";

export interface OwnerRouteStats {
	count: number;
	// Metres.
	distance: number;
	// Metres; computed for the public scope only (the library view shows no
	// elevation total), 0 for the library scope.
	elevationGain: number;
}

// Both scopes aggregate in SQL so a caller never hydrates every Route (with
// waypoints and geometry) to count them, and the totals stay correct beyond any
// listing window. The two distance sums differ by history, not by domain rule:
// `distance` is float4; the library sums it through text (the same
// shortest-form values the driver hands back, accumulated in float8), the
// Profile sums the float4 values directly. They stay apart until someone
// decides which one is right; merging them silently would move Profile totals.
const OWNER_STATS_SQL: Record<OwnerStatsScope, string> = {
	library: `select count(*)::int as count, coalesce(sum("distance"::text::float8), 0) as distance, 0 as elevation
		from "route"
		where "user_id" = ? and "deleted_at" is null`,
	public: `select count(*)::int as count,
		coalesce(sum("distance"), 0)::float as distance,
		coalesce(sum("elevation_gain"), 0)::float as elevation
		from "route"
		where "user_id" = ? and ${PUBLIC_ROUTE_SQL} and "deleted_at" is null`,
};

// Per-owner Route count as a correlated subquery, for list queries that select
// many Users at once (the admin user list). Same rows as `count`: the owner's
// Routes of any visibility, soft-deleted ones excluded. `userAlias` is a fixed
// SQL alias from the caller, never request input.
export function ownerRouteCountSql(userAlias: string): string {
	return `(select count(*)::int from "route" r where r."user_id" = ${userAlias}."id" and r."deleted_at" is null)`;
}

// The two places a stranger browses one owner's public Routes, each with the
// order and window its surface was built with:
// - profile: the Profile page (`/profiles/:handle`), newest PublishedAt first
//   (CONTEXT.md "PublishedAt"), id as the tiebreaker so paging over backfilled
//   or bulk-published ties neither skips nor repeats; 50 Routes.
// - browse: `/routes/by-user/:id`, newest created first, 100 Routes, with the
//   owner loaded for the response's embedded user.
// They disagree on order and window by history; both are kept until someone
// picks one.
export type PublicByOwnerView = "profile" | "browse";

const PUBLIC_BY_OWNER: Record<PublicByOwnerView, FindOptions<Route, "user">> = {
	profile: { orderBy: { publishedAt: "desc nulls last", id: "DESC" }, limit: 50 },
	browse: { populate: ["user"], orderBy: { createdAt: "DESC" }, limit: 100 },
};

// Columns isRouteIndexable reads, plus the id.
const INDEXABLE_GATE_FIELDS = ["id", "name", "distance", "description", "tags", "visibility"] as const;

// The in-memory window for the corpus-wide Indexable reads (Profile sitemap,
// RegionalHubs). Acceptable while the Indexable corpus is small, matching
// RoutesService.findPublicListing's gate=indexable path.
const INDEXABLE_SCAN_LIMIT = 5000;

// The columns, order and window of one Indexable read.
interface IndexableScan {
	fields: string[];
	orderBy?: FindOptions<Route>["orderBy"];
	limit?: number;
}

// A public Route that passed the Indexable gate, with what a RegionalHub
// groups and dates it by.
export type IndexablePlacedRoute = Pick<
	Route,
	"name" | "distance" | "description" | "tags" | "placeCity" | "placeRegion" | "placeCountryCode" | "updatedAt"
>;

@Injectable()
export class RouteLibraryService {
	constructor(private readonly em: EntityManager) {}

	async ownerStats(ownerId: number, scope: OwnerStatsScope): Promise<OwnerRouteStats> {
		const rows = (await this.em.getConnection().execute(OWNER_STATS_SQL[scope], [ownerId])) as Array<{
			count: number;
			distance: number;
			elevation: number;
		}>;
		const row = rows[0];
		if (!row) return { count: 0, distance: 0, elevationGain: 0 };
		return { count: row.count, distance: row.distance, elevationGain: row.elevation };
	}

	// The owner's public Routes for one surface. Unlisted and private Routes
	// never appear: being discoverable is what `public` means (ADR 0027).
	publicByOwner(ownerId: number, view: PublicByOwnerView): Promise<Route[]> {
		return this.em.find(Route, { ...visibleTo(null), user: ownerId }, PUBLIC_BY_OWNER[view]) as Promise<Route[]>;
	}

	// Indexable Routes (CONTEXT.md "Indexable"). SQL prefilters the cheap
	// conditions (public, the quality-floor distance); the canonical gate,
	// isRouteIndexable in @routess/core, decides in memory, so the API and
	// the landing never disagree on what is Indexable.

	// How many of the owner's Routes are Indexable, over all of them rather
	// than any listing window, so the Profile page's noindex decision matches
	// the sitemap (indexableOwners).
	async indexableCountFor(ownerId: number): Promise<number> {
		const candidates = await this.indexable({ user: ownerId }, { fields: [...INDEXABLE_GATE_FIELDS] });
		return candidates.length;
	}

	// Every owner with Indexable Routes: how many, and when the most recent
	// one changed. Reads the newest INDEXABLE_SCAN_LIMIT candidates, so an
	// owner whose Routes all fall past the window is missing.
	async indexableOwners(): Promise<Map<number, { count: number; updatedAt: Date }>> {
		const candidates = await this.indexable(
			{},
			{
				fields: [...INDEXABLE_GATE_FIELDS, "updatedAt", "user"],
				orderBy: { updatedAt: "DESC" },
				limit: INDEXABLE_SCAN_LIMIT,
			},
		);
		const byOwner = new Map<number, { count: number; updatedAt: Date }>();
		for (const route of candidates) {
			const ownerId = route.user.id;
			const entry = byOwner.get(ownerId);
			if (entry) {
				entry.count += 1;
			} else {
				byOwner.set(ownerId, { count: 1, updatedAt: route.updatedAt });
			}
		}
		return byOwner;
	}

	// Indexable Routes of one activity that carry a Place, for the
	// RegionalHubs (CONTEXT.md "RegionalHub"). Same INDEXABLE_SCAN_LIMIT
	// window, unordered.
	indexableWithPlace(activity: RouteActivity): Promise<IndexablePlacedRoute[]> {
		return this.indexable(
			{ activity, placeCity: { $ne: null } },
			{
				fields: [
					"name",
					"distance",
					"description",
					"tags",
					"placeCity",
					"placeRegion",
					"placeCountryCode",
					"updatedAt",
					"visibility",
				],
				limit: INDEXABLE_SCAN_LIMIT,
			},
		);
	}

	private async indexable(where: FilterQuery<Route>, options: IndexableScan): Promise<Route[]> {
		const candidates = await this.em.find(
			Route,
			{
				...(where as object),
				...visibleTo(null),
				distance: { $gte: INDEXABLE_MIN_DISTANCE_METERS },
			} as FilterQuery<Route>,
			options as unknown as FindOptions<Route>,
		);
		return (candidates as Route[]).filter((route) => isRouteIndexable(route));
	}

	// The owner's whole RouteLibrary, oldest first, up to `limit` Routes:
	// every visibility, full rows (waypoints and geometry). For the owner's
	// own data export; never for a stranger.
	libraryOf(ownerId: number, limit: number): Promise<Route[]> {
		return this.em.find(Route, { user: ownerId }, { orderBy: { createdAt: "ASC" }, limit });
	}

	// How many Routes the owner has saved (the RouteLibrary's size). Pass the
	// transaction's EntityManager when the count must see that transaction,
	// as the saved-Route allowance does under its User row lock.
	count(ownerId: number, em: EntityManager = this.em): Promise<number> {
		return em.count(Route, { user: ownerId });
	}
}
