import { EntityManager } from "@mikro-orm/core";
import { Injectable } from "@nestjs/common";

import { Route } from "../entities/route.entity";
import { PUBLIC_ROUTE_SQL } from "../routes/route-access";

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

	// How many Routes the owner has saved (the RouteLibrary's size). Pass the
	// transaction's EntityManager when the count must see that transaction,
	// as the saved-Route allowance does under its User row lock.
	count(ownerId: number, em: EntityManager = this.em): Promise<number> {
		return em.count(Route, { user: ownerId });
	}
}
