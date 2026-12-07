import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// Architecture guard (deepening report 2026-12, next-seven #8): the API's
// response shapes are declared once, in this directory. The API's DTOs
// `implements` them, so tsc covers the API; this test covers the clients,
// which have no compiler link to the API and used to re-declare the shapes
// by hand (and drift). A shape is recognised by a fingerprint: field names
// that only that shape carries together.
const FINGERPRINTS: Record<string, string[]> = {
	GenerationCandidateWire: ["bearingDeg", "overlapPct", "surfaceMetersByBucket"],
	ExternalRouteWire: ["slugId", "geometry", "source", "kind"],
	RouteSourceWire: ["key", "license", "attribution", "url"],
	RouteWire: ["visibility", "shareToken", "tags"],
	RouteForkWire: ["externalRouteId", "license", "attribution"],
	PublicUserWire: ["handle", "idHash"],
};

const REPO = join(import.meta.dir, "../../../..");
const CLIENT_SOURCES = new Bun.Glob("apps/{web,cli,landing}/{src,lib,app}/**/*.{ts,tsx}");

// Each `interface X {` / `type X = {` declaration with its body, up to the
// closing brace at the declaration's own indentation.
function declarations(source: string): { name: string; body: string }[] {
	const found: { name: string; body: string }[] = [];
	const head = /^([ \t]*)(?:export\s+)?(?:interface\s+(\w+)[^{\n]*|type\s+(\w+)\s*=\s*)\{\s*$/gm;
	for (const match of source.matchAll(head)) {
		const indent = match[1] ?? "";
		const start = (match.index ?? 0) + match[0].length;
		const close = source.indexOf(`\n${indent}}`, start);
		found.push({ name: match[2] ?? match[3] ?? "", body: source.slice(start, close === -1 ? undefined : close) });
	}
	return found;
}

describe("wire shapes", () => {
	it("recognises a hand-written copy", () => {
		const copy =
			"interface ApiCandidate {\n\tbearingDeg: number;\n\toverlapPct: number;\n\tsurfaceMetersByBucket: X;\n}\n";
		expect(declarations(copy)).toHaveLength(1);
		expect(FINGERPRINTS.GenerationCandidateWire?.every((field) => declarations(copy)[0]?.body.includes(field))).toBe(
			true,
		);
	});

	it("are imported from @routess/core by web, cli and landing, never re-declared", async () => {
		const copies: string[] = [];
		for await (const path of CLIENT_SOURCES.scan({ cwd: REPO })) {
			if (/\.test\.tsx?$/.test(path) || path.includes("routeTree.gen")) continue;
			const source = await Bun.file(join(REPO, path)).text();
			for (const declaration of declarations(source)) {
				for (const [shape, fields] of Object.entries(FINGERPRINTS)) {
					if (fields.every((field) => new RegExp(`\\b${field}\\??:`).test(declaration.body))) {
						copies.push(`${path}: ${declaration.name} re-declares ${shape}`);
					}
				}
			}
		}
		expect(copies).toEqual([]);
	});
});
