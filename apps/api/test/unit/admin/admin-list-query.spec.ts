import { adminListSql, adminPage, orderBySql, SqlWhere } from "../../../src/admin/admin-list-query";
import { AdminService } from "../../../src/admin/admin.service";
import {
	PLAN_KIND_SQL,
	PLAN_SUMMARY_JOINS_SQL,
	PRO_PERMANENT_SQL,
	PRO_UNTIL_SORT_SQL,
	PRO_UNTIL_SQL,
} from "../../../src/entitlements/plan-status";
import { ownerRouteCountSql } from "../../../src/route-library/route-library.service";

// Whitespace is not behaviour; compare statements with it collapsed.
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

describe("adminPage", () => {
	it("clamps the page to at least 1 and the size to 1..100", () => {
		expect(adminPage(0, 0)).toEqual({ page: 1, pageSize: 1, offset: 0 });
		expect(adminPage(-3, 500)).toEqual({ page: 1, pageSize: 100, offset: 0 });
		expect(adminPage(3, 25)).toEqual({ page: 3, pageSize: 25, offset: 50 });
	});
});

describe("orderBySql", () => {
	const columns = { createdAt: `t."created_at"`, name: `t."name"` };

	it("orders by the allowlisted column, nulls last, with a descending tiebreak", () => {
		expect(orderBySql(columns, "name", "asc", `t."id"`)).toBe(`order by t."name" asc nulls last, t."id" desc`);
	});

	it("falls back to createdAt for an unknown or missing key", () => {
		expect(orderBySql(columns, "drop table", "desc", `t."id"`)).toBe(
			`order by t."created_at" desc nulls last, t."id" desc`,
		);
		expect(orderBySql(columns, undefined, "desc", `t."id"`)).toBe(
			`order by t."created_at" desc nulls last, t."id" desc`,
		);
	});
});

describe("SqlWhere", () => {
	it("joins clauses with and, binding arguments in clause order", () => {
		const where = new SqlWhere(`a is null`).and(`b = ?`, 1).in(`c`, ["x", "y"]).and(`d ilike ?`, "%q%");
		expect(where.sql).toBe(`a is null and b = ? and c in (?, ?) and d ilike ?`);
		expect(where.args).toEqual([1, "x", "y", "%q%"]);
	});

	it("adds no in-clause for an empty or missing list", () => {
		const where = new SqlWhere(`a is null`).in(`c`, []).in(`d`, undefined);
		expect(where.sql).toBe(`a is null`);
		expect(where.args).toEqual([]);
	});
});

describe("adminListSql", () => {
	it("binds leading arguments before the where clause's, and the page after", () => {
		const sql = adminListSql({
			columns: `t."id"`,
			from: `from "t" t join "u" u on u."at" <= ?`,
			countFrom: `from "t" t`,
			where: new SqlWhere(`t."x" = ?`).and(`t."y" = ?`, 7),
			orderBy: `order by t."id" desc`,
			page: adminPage(2, 10),
			leadingArgs: ["now"],
		});
		expect(sql.countSql).toBe(`select count(*)::int as count from "t" t where t."x" = ? and t."y" = ?`);
		expect(sql.countArgs).toEqual(["now", 7]);
		expect(sql.pageSql).toBe(
			`select t."id" from "t" t join "u" u on u."at" <= ? where t."x" = ? and t."y" = ? order by t."id" desc limit ? offset ?`,
		);
		expect(sql.pageArgs).toEqual(["now", 7, 10, 10]);
	});
});

// The service still sends, statement for statement, what it sent before the
// list SQL moved into admin-list-query.ts.
describe("AdminService lists", () => {
	function serviceRecording(rowsFor: (sql: string) => unknown[]) {
		const calls: Array<{ sql: string; args: unknown[] }> = [];
		const em = {
			getConnection: () => ({
				execute: async (sql: string, args: unknown[]) => {
					calls.push({ sql: norm(sql), args });
					return rowsFor(sql);
				},
			}),
		};
		const service = new AdminService(
			{} as never,
			{} as never,
			{} as never,
			em as never,
			{} as never,
			{} as never,
			{} as never,
			{} as never,
			{} as never,
		);
		return { service, calls };
	}

	it("listUsers: count then page, plan summary joins bound to now, every filter", async () => {
		const { service, calls } = serviceRecording((sql) =>
			sql.includes("count(*)::int as count from")
				? [{ count: "1" }]
				: [
						{
							id: 4,
							email: "a@b.c",
							name: "A",
							role: "user",
							isEmailVerified: true,
							createdAt: "2026-01-02T03:04:05.000Z",
							deletedAt: null,
							lastActiveAt: new Date("2026-02-01T00:00:00Z"),
							routeCount: "3",
							planKind: "pro_expired",
							proUntil: "2026-01-31T00:00:00.000Z",
							proPermanent: 0,
						},
					],
		);
		const result = await service.listUsers({
			page: 2,
			pageSize: 20,
			search: " ann ",
			role: "admin",
			verified: false,
			plan: ["free", "pro_paid"],
			sort: "proUntil",
			dir: "asc",
		});

		const where = `u."deleted_at" is null and (u."email" ilike ? or u."name" ilike ?) and u."role" = ? and u."is_email_verified" = ? and ${PLAN_KIND_SQL} in (?, ?)`;
		expect(calls).toHaveLength(2);
		expect(calls[0].sql).toBe(
			norm(`select count(*)::int as count from "user" u ${PLAN_SUMMARY_JOINS_SQL} where ${where}`),
		);
		expect(calls[1].sql).toBe(
			norm(`select u."id", u."email", u."name", u."role", u."is_email_verified" as "isEmailVerified",
			        u."created_at" as "createdAt", u."deleted_at" as "deletedAt",
			        (select max(s."last_activity") from "session" s where s."user_id" = u."id") as "lastActiveAt",
			        ${ownerRouteCountSql("u")} as "routeCount",
			        ${PLAN_KIND_SQL} as "planKind", ${PRO_UNTIL_SQL} as "proUntil", ${PRO_PERMANENT_SQL} as "proPermanent"
			 from "user" u
			 ${PLAN_SUMMARY_JOINS_SQL}
			 where ${where}
			 order by ${PRO_UNTIL_SORT_SQL} asc nulls last, u."id" desc
			 limit ? offset ?`),
		);
		const [now, ...filterArgs] = calls[0].args;
		expect(now).toBeInstanceOf(Date);
		expect(filterArgs).toEqual(["%ann%", "%ann%", "admin", false, "free", "pro_paid"]);
		// One `now` for both statements.
		expect(calls[1].args).toEqual([now, ...filterArgs, 20, 20]);

		expect(result).toEqual({
			items: [
				{
					id: 4,
					email: "a@b.c",
					name: "A",
					role: "user",
					isEmailVerified: true,
					routeCount: 3,
					createdAt: "2026-01-02T03:04:05.000Z",
					lastActiveAt: "2026-02-01T00:00:00.000Z",
					deletedAt: null,
					plan: { kind: "pro_expired", plan: "free", proUntil: "2026-01-31T00:00:00.000Z", permanent: false },
				},
			],
			total: 1,
			page: 2,
			pageSize: 20,
		});
	});

	it("listUsers: deleted only, no filters, default sort", async () => {
		const { service, calls } = serviceRecording((sql) => (sql.includes("count(*)") ? [] : []));
		const result = await service.listUsers({ page: 0, pageSize: 1000, deletedOnly: true, plan: [] });
		expect(calls[0].sql).toBe(
			norm(`select count(*)::int as count from "user" u ${PLAN_SUMMARY_JOINS_SQL} where u."deleted_at" is not null`),
		);
		expect(calls[1].sql).toEndWith(
			`where u."deleted_at" is not null order by u."created_at" desc nulls last, u."id" desc limit ? offset ?`,
		);
		expect(calls[1].args.slice(1)).toEqual([100, 0]);
		expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 100 });
	});

	it("listRoutes: count skips the owner join; every filter, bound in order", async () => {
		const { service, calls } = serviceRecording((sql) =>
			sql.includes("count(*)::int as count from")
				? [{ count: 2 }]
				: [
						{
							id: 9,
							name: "Loop",
							activity: null,
							visibility: "public",
							distance: "1234.5",
							duration: null,
							elevationGain: 0,
							createdAt: new Date("2026-03-01T00:00:00Z"),
							deletedAt: "2026-03-02T00:00:00.000Z",
							ownerId: 4,
							ownerEmail: "a@b.c",
							ownerName: "A",
						},
					],
		);
		const result = await service.listRoutes({
			page: 1,
			pageSize: 50,
			search: "loop",
			userId: 4,
			visibility: ["public", "unlisted"],
			activity: ["cycling"],
			problemsOnly: true,
			deletedOnly: true,
			sort: "owner",
		});

		const where = `r."deleted_at" is not null and r."name" ilike ? and r."user_id" = ? and r."visibility" in (?, ?) and r."activity" in (?) and (r."geometry" is null or r."geometry"::text = '[]') and r."provenance" in ('valhalla', 'generation')`;
		expect(calls[0].sql).toBe(norm(`select count(*)::int as count from "route" r where ${where}`));
		expect(calls[0].args).toEqual(["%loop%", 4, "public", "unlisted", "cycling"]);
		expect(calls[1].sql).toBe(
			norm(`select r."id", r."name", r."activity", r."visibility",
			        r."distance", r."duration", r."elevation_gain" as "elevationGain",
			        r."created_at" as "createdAt", r."deleted_at" as "deletedAt",
			        u."id" as "ownerId", u."email" as "ownerEmail", u."name" as "ownerName"
			 from "route" r
			 join "user" u on u."id" = r."user_id"
			 where ${where}
			 order by u."email" desc nulls last, r."id" desc
			 limit ? offset ?`),
		);
		expect(calls[1].args).toEqual(["%loop%", 4, "public", "unlisted", "cycling", 50, 0]);
		expect(result).toEqual({
			items: [
				{
					id: 9,
					name: "Loop",
					activity: null,
					visibility: "public",
					distance: 1234.5,
					duration: null,
					elevationGain: 0,
					owner: { id: 4, email: "a@b.c", name: "A" },
					createdAt: "2026-03-01T00:00:00.000Z",
					deletedAt: "2026-03-02T00:00:00.000Z",
				},
			],
			total: 2,
			page: 1,
			pageSize: 50,
		});
	});
});
