// The admin list pages (users, routes) share one shape: a where clause built
// from optional filters, a whitelisted sort, a clamped page, and a count over
// the same filters. This Module owns that shape as pure SQL text plus bound
// arguments; the service runs the two statements and maps rows.
//
// Every filter value is bound (`?`); only fixed SQL fragments from this file's
// callers are interpolated, never request input.

export type SqlArg = string | number | boolean | Date;

export type SortDir = "asc" | "desc";

// A page request, clamped: page >= 1, 1 <= pageSize <= 100.
export interface AdminPage {
	page: number;
	pageSize: number;
	offset: number;
}

const MAX_PAGE_SIZE = 100;

export function adminPage(page: number, pageSize: number): AdminPage {
	const clampedPage = Math.max(1, page);
	const clampedSize = Math.min(MAX_PAGE_SIZE, Math.max(1, pageSize));
	return { page: clampedPage, pageSize: clampedSize, offset: (clampedPage - 1) * clampedSize };
}

// `order by <column> <dir> nulls last, <tiebreak> desc`. An unknown or
// missing sort key falls back to the `createdAt` column; `columns` is an
// allowlist, so the request only ever picks a key.
export function orderBySql(
	columns: Record<string, string>,
	sort: string | undefined,
	dir: SortDir,
	tiebreak: string,
): string {
	const column = (sort && columns[sort]) || columns.createdAt;
	const direction = dir === "asc" ? "asc" : "desc";
	return `order by ${column} ${direction} nulls last, ${tiebreak} desc`;
}

// An `and`-joined where clause and its bound arguments, in order.
export class SqlWhere {
	private readonly clauses: string[] = [];
	private readonly bound: SqlArg[] = [];

	constructor(first: string) {
		this.clauses.push(first);
	}

	// Adds `clause` with its arguments, in placeholder order.
	and(clause: string, ...args: SqlArg[]): this {
		this.clauses.push(clause);
		this.bound.push(...args);
		return this;
	}

	// `<expr> in (?, ?, …)` over `values`; no clause at all when there are none.
	in(expr: string, values: readonly SqlArg[] | undefined): this {
		if (!values?.length) return this;
		return this.and(`${expr} in (${values.map(() => "?").join(", ")})`, ...values);
	}

	get sql(): string {
		return this.clauses.join(" and ");
	}

	get args(): SqlArg[] {
		return [...this.bound];
	}
}

export interface AdminListSpec {
	// The select list, without `select`.
	columns: string;
	// The page query's `from` clause with its joins, keyword included (so a
	// grep for a raw query on a table still finds it, see
	// test/unit/route-library/route-read-boundary.spec.ts).
	from: string;
	// The count's `from` clause, when it can skip the page's joins.
	countFrom?: string;
	where: SqlWhere;
	orderBy: string;
	page: AdminPage;
	// Arguments bound before the where clause's, for placeholders in `from`
	// (and `countFrom`, which must bind the same ones).
	leadingArgs?: SqlArg[];
}

export interface AdminListSql {
	countSql: string;
	countArgs: SqlArg[];
	pageSql: string;
	pageArgs: SqlArg[];
}

export function adminListSql(spec: AdminListSpec): AdminListSql {
	const args = [...(spec.leadingArgs ?? []), ...spec.where.args];
	return {
		countSql: `select count(*)::int as count ${spec.countFrom ?? spec.from} where ${spec.where.sql}`,
		countArgs: args,
		pageSql: `select ${spec.columns} ${spec.from} where ${spec.where.sql} ${spec.orderBy} limit ? offset ?`,
		pageArgs: [...args, spec.page.pageSize, spec.page.offset],
	};
}

// Postgres hands timestamps back as Date or string depending on the column
// and driver path; the DTOs carry ISO strings.
export function isoOrNull(value: Date | string | null | undefined): string | null {
	return value ? new Date(value).toISOString() : null;
}

export function numberOrNull(value: number | string | null | undefined): number | null {
	return value == null ? null : Number(value);
}
