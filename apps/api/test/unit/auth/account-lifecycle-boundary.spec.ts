import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// Architecture guard (deepening report 2026-12, next-seven #5): User account
// lifecycle transitions live in AccountLifecycle. Setting a User's deletedAt
// or deletionStatus, or soft-deleting / reviving Routes in bulk by owner,
// anywhere else is a copy of the state machine waiting to drift, so new ones
// fail here. Same idea as test/unit/routes/route-access-boundary.spec.ts.

const SRC = join(import.meta.dir, "../../../src");

// `user.deletedAt = …`, `route.deletedAt = …`, `deletionStatus = "…"`, and raw
// SQL that writes `deleted_at` on the user or route table. Comments are
// stripped before matching.
const LIFECYCLE_WRITE =
	/\b(?:user|route)\.deletedAt\s*=(?!=)|\bdeletionStatus\s*=\s*["']|update "(?:user|route)" set "deleted_at"/g;

const OWNER = "auth/account-lifecycle.ts";

// Writes that are not an account transition, each with its reason and the
// exact count, so a new one in the same file still fails.
const NOT_ACCOUNT_LIFECYCLE: Record<string, { count: number; reason: string }> = {
	"routes/routes.service.ts": { count: 1, reason: "the owner deletes one Route" },
	"external-routes/external-routes.service.ts": { count: 1, reason: "seed sync retires one ExternalRoute fork" },
};

// Copies the migration has not reached yet; each slice shrinks this list.
const PENDING: Record<string, { count: number; reason: string }> = {
	"admin/admin.service.ts": {
		count: 4,
		reason: "single-Route moderation (2, stays) and softDeleteUser's cascade (2, slice 2)",
	},
	"users/users.service.ts": { count: 3, reason: "self deletion's cascade (slice 2)" },
	"auth/auth.service.ts": { count: 3, reason: "Google sign-in revive (slice 3)" },
};

function stripComments(source: string): string {
	return source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

async function writeCounts(): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: SRC })) {
		if (file.endsWith(".spec.ts") || file.endsWith(".test.ts")) continue;
		if (file === OWNER || file.startsWith("entities/") || file.startsWith("migrations/")) continue;
		const source = stripComments(await Bun.file(join(SRC, file)).text());
		const hits = source.match(LIFECYCLE_WRITE)?.length ?? 0;
		if (hits > 0) counts.set(file, hits);
	}
	return counts;
}

describe("User account transitions live in AccountLifecycle", () => {
	it("no module outside AccountLifecycle writes a User's deletion state or bulk-cascades Routes", async () => {
		const counts = await writeCounts();
		const allowed = { ...NOT_ACCOUNT_LIFECYCLE, ...PENDING };
		const unexpected = [...counts].filter(([file, n]) => allowed[file]?.count !== n);
		const stale = Object.entries(allowed).filter(([file, { count }]) => (counts.get(file) ?? 0) !== count);
		// A stale entry means a copy was removed: lower or drop it here.
		expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] });
	});
});
