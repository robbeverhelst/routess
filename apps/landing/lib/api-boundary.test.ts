import { describe, expect, it } from "bun:test";

// lib/api.ts is the landing's one door to the API. Nothing else may build an
// API request by hand: no second base URL, no hand-passed internal header, no
// literal revalidate tier.
const ROOT = `${import.meta.dir}/..`;
const API_DOOR = "lib/api.ts";

// Every other fetch() the landing makes, and why it is not an API call.
const NON_API_FETCHES: Record<string, string> = {
	"app/r/[slugId]/og.png/route.ts": "Mapbox Static Images, server-side with a Referer",
	"app/components/MiniPlanner.tsx": "Mapbox Directions from the browser",
};

async function sources(): Promise<{ file: string; source: string }[]> {
	const out: { file: string; source: string }[] = [];
	const glob = new Bun.Glob("{app,lib}/**/*.{ts,tsx}");
	for await (const file of glob.scan({ cwd: ROOT })) {
		if (file.endsWith(".test.ts") || file === API_DOOR) continue;
		out.push({ file, source: await Bun.file(`${ROOT}/${file}`).text() });
	}
	return out;
}

describe("landing API access boundary", () => {
	it("only lib/api.ts knows the API base URL, the internal key and the revalidate tiers", async () => {
		const offenders = (await sources())
			.filter(({ source }) =>
				/process\.env\.(API_URL|PUBLIC_API_URL|INTERNAL_KEY)|INTERNAL_REQUEST_HEADER|x-routess-internal|internalHeaders\(|revalidate:/.test(
					source,
				),
			)
			.map(({ file }) => file);
		expect(offenders).toEqual([]);
	});

	it("every other fetch() is a known non-API call", async () => {
		const fetchers = (await sources()).filter(({ source }) => /\bfetch\(/.test(source)).map(({ file }) => file);
		expect(fetchers.sort()).toEqual(Object.keys(NON_API_FETCHES).sort());
	});

	// The activity union is core's RouteActivity; a re-typed literal drifts
	// silently when core adds an activity.
	it("response types use core's RouteActivity instead of re-typing it", async () => {
		const offenders = (await sources())
			.filter(({ source }) => /"run"\s*\|\s*"cycle"|"cycle"\s*\|\s*"walk"/.test(source))
			.map(({ file }) => file);
		expect(offenders).toEqual([]);
	});
});
