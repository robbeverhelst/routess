# Deepening opportunities, December 2026

A read-only architecture review of four surfaces: `apps/api` (NestJS), `apps/landing` (Next.js), `packages/core`, and the RouteGeneration pipeline that spans the last two. Written on 2026-12-06 against `a2db8b98` (main). No code was changed and nothing was run; every claim below comes from reading the code, so the two access findings in opportunity 1 should be confirmed with a failing integration test before they are treated as bugs.

The aim is the one the `improve-codebase-architecture` skill sets: find **shallow** Modules, where callers must know nearly as much as the implementation does, and propose **deep** ones, where a lot of behaviour sits behind a small Interface. Depth buys **leverage** for callers (one implementation pays back across N call sites) and **locality** for maintainers (change, bugs and tests concentrate in one place). The test for whether a Module earns its keep is the **deletion test**: delete it and see whether complexity vanishes (it was a pass-through) or reappears across its callers (it was hiding something). A **Seam** is where an Interface lives; an **Adapter** is a concrete thing that satisfies it, and one Adapter means the Seam is hypothetical while two make it real.

Domain terms are CONTEXT.md's. Decisions already recorded in ADRs are taken as settled and not re-argued: 0011 (Routes module stays shallow until invariants exist, with its RouteWriter amendment), 0012 (soft-delete filter), 0013 (domain events for telemetry), 0025 (public route URL), 0027 (RouteVisibility is the only access control), 0029/0031/0037 (generation pipeline, surface-first placement, server-side anchor fill), 0032 (layered caching), 0034 (routing centralised in the API), 0036 (guard stacks stay explicit), 0039/0040 (Plans, Entitlements, admin audit). Several opportunities below *apply* an ADR more fully rather than reopening it, and say so.

## Summary

| # | Opportunity | Surface | What concentrates | Risk |
|---|---|---|---|---|
| 1 | One Module decides who may read a Route | api, core | ~20 visibility checks in 5 modules, the public-ref rule copied 5× across 3 apps, 2 drifted copies | medium (access semantics; one ADR 0027 amendment) |
| 2 | The GenerationCandidate lifecycle moves into core behind a routing port | generation | the riskiest logic of an 825-line orchestrator (refine, repair, wave, shed policy) becomes pure and testable | medium (behaviour must not drift; 32 end-to-end specs are the net) |
| 3 | One Module builds a public page's head and alternates | landing | 10 sister-locale ternaries, 9 alternates blocks, 9 OpenGraph blocks, 3 breadcrumb builders, 1 sitemap drift | low (SEO-visible output; snapshot first) |
| 4 | Landing API access Module | landing | 7 fetch sites, 3 base-URL declarations, 4 error policies, 2 user-visible failure modes | low |
| 5 | Account lifecycle Module | api | 4 implementations of soft-delete/restore/revive, 2 login paths that disagree | medium (auth) |
| 6 | Route read model (`route-library` grows up) | api | 8 modules querying the `route` table, 5 copies of the Indexable gate, owner stats computed 4 ways | low |
| 7 | RouteDraft store moves to web next to RouteDraftEditor | core, web | 685 web-only lines and a `zustand` runtime dependency leave core; 13 editor bypasses close | low |
| 8 | Wire shapes declared once | core, api-client, api, landing, cli | Route ×4, ExternalRoute ×3, GenerationCandidate ×3, Feature ×3 | low |
| 9 | RoutingEngine Adapter emits classified edges; snap policy in core | generation | Valhalla strings stop at `ValhallaEngine`; one snap and bearing-tolerance rule | low |
| 10 | One GPX Module | core, api, web, cli | 2 writers, 3 readers, 6 XML-escape copies | low |

The last section answers the brief's question for #135: where entitlements should live in this architecture. Short answer: where they already are, in `apps/api/src/entitlements`, with three seams tightened (one writer, one vocabulary, one placement rule) and nothing new invented.

---

## 1. One Module decides who may read a Route

### Current shape

ADR 0027 says every route-read code path keeps "its single visibility check". The check exists in one form, but it is pasted by hand into each module that reads a Route:

- **Single-Route decisions, 9 sites.** The owner-or-public rule is in `apps/api/src/routes/routes.service.ts:139-145` (`findOne`) and again at `:285-292` (`findForGpx`). The rule that a share token serves anything but `private` is at `:154` and again at `:298`. `apps/api/src/social/social.service.ts:138-146` (`createShare`) carries a third variant: `private` gives the owner a coded 409 and everyone else a 404. `social.service.ts:175, 214, 242` filter with `visibility: { $ne: "private" }`. `apps/api/src/collections/collections.service.ts:39` filters member Routes with `r.visibility !== "private"` for non-owners.
- **"Public only" query predicates, 8 sites.** `routes.service.ts:182, 240`; `apps/api/src/profiles/profiles.service.ts:35, 48` (raw SQL `"visibility" = 'public'`), `:65, 91`; `social.service.ts:110`; `apps/api/src/places/regional-hubs.service.ts:68`.
- **The canonical-ref rule** (a public Route is addressed by id, an unlisted one by its shareToken) is written out five times across three apps: `profiles.service.ts:127`, `social.service.ts:329`, `apps/landing/app/r/[slugId]/page.tsx:69`, `apps/web/src/screens/PublicRouteScreen.tsx:22` and `apps/web/src/modals/ShareModal.tsx:165`. Web additionally builds the slug-id by hand at `PublicRouteScreen.tsx:36, 175` instead of calling `buildRouteSlugId`. The parsing half of ADR 0025 *is* shared (`packages/core/src/utils/slug.ts`); the policy half above it is not.
- **Indexability drift.** Landing uses `isRouteIndexable`; the SPA's public route screen sets `index,follow` for any `public` Route (`PublicRouteScreen.tsx:198`), so a public Route below the quality bar is indexable on the app origin and `noindex` on the landing host. `docs/agents/seo.md` says below-the-bar Routes render with `noindex`.
- **Collection visibility** repeats the same owner/public/token rule for Collections at `collections.service.ts:103-104, 117`.
- **Five Route-shaped mappers**: `toRouteResponseDto` and `toPublicRouteSummaryDto` (`routes/route.mapper.ts`), `toProfileRouteDto` exported from `profiles.service.ts:122` and imported by social, a 40-line hand-written detail mapper in `admin/admin.service.ts:444-486`, and `toExternalRouteSummaryDto`. `toRouteResponseDto` always includes `favourite` and `shareToken`, whoever the viewer is, so no mapper can express an owner-only field.

Two copies have drifted, and neither drift is tested:

- **(a) A signed-in User can obtain the unlisted ref of a Route they do not own.** `RoutesService.findOne` refuses to serve unlisted Routes by numeric id because ids are enumerable. `SocialService.createShare(senderId, routeId, …)` loads any Route by id and rejects only `private`; it never checks that the sender owns an unlisted Route. The share response (`social.service.ts:307`) and the recipient's inbox both return `toProfileRouteDto(route)`, whose `slugId` is built from the `shareToken` when the Route is unlisted. `social.integration.spec.ts:285` covers sharing someone else's *private* Route, not an unlisted one. Severity is bounded (unlisted is the link-capability tier, not `private`), but it defeats the tier's premise.
- **(b) A public Collection served by id includes the share tokens of its unlisted members.** `collections.service.ts:39, 63` map non-private members with the full `toRouteResponseDto`. That may be intended (the owner chose to expose them through the Collection), but nothing in the code or ADR 0027 names the decision.

A smaller disagreement: SocialService loads Routes through the repository "so the soft-delete filter applies" (`social.service.ts:170-172`), while CollectionsService relies on `populate: ["routes.route"]`. The two modules assume opposite things about whether relation populate honours the ADR 0012 filter. No test deletes a Route that sits in a Collection.

Deletion test: there is no Module to delete. The complexity is already spread across N callers, which is the signal the skill looks for. Changing the rule today means editing about twenty sites in five modules and three apps.

### Proposed Module and Interface

Two pieces, one pure and one impure.

**In `@routess/core`, pure:** the public-reference policy, next to the slug helpers it completes.

```ts
// packages/core/src/utils/public-route-link.ts
type LinkableRoute = { id: number; name: string; visibility: RouteVisibility; shareToken: string; distance?: number | null; description?: string | null; tags?: string[] };
type PublicRouteLink = { ref: number | string; slugId: string; indexable: boolean };

// The link a stranger may follow, or null for a private Route.
// public  -> ref is the id, indexable when the quality gate passes
// unlisted-> ref is the shareToken, never indexable
export function publicRouteLink(route: LinkableRoute): PublicRouteLink | null;
export function externalRouteLink(route: ...): PublicRouteLink;
```

Replaces the five canonical-ref copies, the two hand-built slug-ids, and the SPA's indexability drift (it would call `indexable` instead of checking `visibility`).

**In `apps/api/src/routes`, impure:** a `RouteAccess` Module that is the only place the RouteVisibility rules are evaluated.

```ts
// apps/api/src/routes/route-access.ts
type Viewer = { id: number } | null;
type RouteRef = { id: number } | { shareToken: string };

@Injectable()
export class RouteAccess {
  // The Route `ref` names, when `viewer` may read it; otherwise NotFound
  // (never Forbidden: existence must not leak). By id: the owner always,
  // anyone else only `public`. By token: anything but `private`.
  readable(viewer: Viewer, ref: RouteRef, opts?: { populate?: ... }): Promise<Route>;

  // The owner's view of their own Route, or NotFound. (What
  // findOwnedRouteOrFail does today.)
  owned(viewer: { id: number }, id: number): Promise<Route>;

  // Query fragment for lists: what `viewer` may see among other people's
  // Routes (public only) plus everything they own. Exported twice, as a
  // MikroORM FilterQuery and as a SQL predicate, the way plan-status.ts does.
  visibleTo(viewer: Viewer): FilterQuery<Route>;
  static readonly PUBLIC_SQL = `"visibility" = 'public'`;
}

// route.mapper.ts becomes viewer-aware:
export function toRouteResponseDto(route: Route, viewer: Viewer, salt: string): RouteResponseDto;
// owner shape carries shareToken and favourite; a stranger's shape does not.
```

Invariants the Interface promises, so callers stop re-deriving them: 404 not 403; unlisted is never served by id to a non-owner; a `private` Route is unreachable with its token; the owner shape is the only one carrying `shareToken`. Everything else about the Route (invariants on write, RouteWriter, updates) stays exactly where ADR 0011 put it; this Module is read-side only.

### PR-sized slices

1. **`publicRouteLink` in core** (small). Add the function with unit tests for each RouteVisibility, then replace the five ref copies and the two hand-built slug-ids. The SPA's robots meta switches to `indexable`. Pure, no behaviour change except the SEO drift fix, which is a one-line decision to record in the PR.
2. **`RouteAccess.readable` and `owned`** (medium). Introduce the Module, route `RoutesService.findOne`, `findOneByShareToken`, `findForGpx` and the update/remove paths through it. Then route `SocialService.createShare` through `readable(sender, { id })` while keeping the owner's 409 for `private`. This closes (a): a non-owner can only share a Route they could read by id, which is a public one. Ships with the failing-then-passing integration test described below.
3. **Viewer-aware mapper** (small, one decision). Change `toRouteResponseDto` to take the viewer; non-owner shapes drop `shareToken` and `favourite`. Collections' detail response uses it, which closes (b) in one direction. If the other direction is wanted (a public Collection deliberately exposes unlisted members' links), record it as an amendment to ADR 0027 and make the mapper's "collection member" shape explicit instead of accidental.
4. **`visibleTo` and the SQL twin** (medium). Replace the eight public-only predicates in profiles, social, regional-hubs and the routes listing. `toProfileRouteDto` moves into `route.mapper.ts`; `profiles` and `social` stop importing a mapper from a service file.
5. **Collections reuse** (small). Collection visibility uses the same rule through a tiny shared `visibilityRule(owner, viewer, visibility, byToken)` the two Modules call, so the Collection and Route tiers cannot diverge.

### Risk

- Access semantics change in step 2 (unlisted-by-id in `createShare`); it is a tightening, and the existing `route-visibility` and `social` integration specs guard the rest.
- The raw-SQL predicate in `profiles.service.ts:48` cannot take a MikroORM fragment; the SQL twin on the same Module keeps the two from drifting (the pattern `entitlements/plan-status.ts` already uses).
- The populate-versus-filter question (ADR 0012) is a latent bug either way; step 2's test suite adds the "soft-deleted Route inside a Collection" case and whichever module turns out wrong gets fixed with the test.
- ADR 0027 is applied, not changed, except for the one named decision in step 3.

### Guard tests

- `route-visibility.integration.spec.ts`: a signed-in User shares someone else's **unlisted** Route by id and gets 404; the owner sharing their own unlisted Route still succeeds and the recipient's inbox entry carries the token ref.
- Collection detail read by a stranger: unlisted members carry no `shareToken` (or do, once the decision in step 3 is recorded; the test states whichever is chosen).
- A soft-deleted Route inside a Collection is absent from the Collection's detail for owner and stranger alike.
- `public-route-link.test.ts` in core: `private` returns null; `unlisted` uses the token and is never indexable; `public` uses the id and follows `isRouteIndexable`.
- An architecture test in `apps/api/test/unit/routes/`: a `Bun.Glob` walk over `apps/api/src` asserting that string comparisons against `"private"`/`"public"`/`"unlisted"` on `visibility` occur only in `routes/route-access.ts`, `routes/route.mapper.ts` and the entities. The repo already runs a lint-like test this way in `scripts/bun-native-check.ts`; this is the same idea for an access rule.

---

## 2. The GenerationCandidate lifecycle moves into core behind a routing port

### Current shape

ADR 0029 describes RouteGeneration as "a staged pipeline of pure functions in `@routess/core`, orchestrated by a NestJS module". The pure stages exist and are well tested: 87 tests across `packages/core/src/generation/*.test.ts` (anchors, corridor, fan, isochrone, scoring, selection, spur, surface-anchors) plus 52 in `core/routing`. The orchestration is where the interesting logic ended up, and it is not pure:

- `apps/api/src/generation/generation.service.ts` is 825 lines: one public method, ten private methods, three module-level functions, 42 imported symbols from core. It carries nine distinct responsibilities: tactic ordering (fan → isochrone fallback → surface wave), engine request shapes (`through`/`break`, attribute lists at `:722-733, 760-768`), snap policy (`BAD_EDGE_USES`, `MIN_EDGE_REACH`, the surface nudge, snap-distance limits at `:75-114, 385-398`), geometry post-processing (leg stitching `:739-753`, `projectOntoGeometry` `:152-175`), surface aggregation (`metersByBucket` `:665-668`), NetworkFit mode selection, telemetry and call counting (`countCall` threaded through six signatures), a hand-rolled four-worker queue (`:431-447`), and error policy (eight `try` blocks; `RoutingShedError` is rethrown at `:450, 577`, swallowed at `:502, 540`, and turned into an empty list at `:531`).
- The per-candidate lifecycle, route → refine for distance → re-apply anchors → trace → score → repair spur vias → re-route and re-score → keep the better one, lives only in `buildCandidate` / `scoreRouted` (`:592-652`), interleaved with I/O. It is the most intricate logic in the feature and it has no isolated test surface: refine-versus-original, repair-wins-on-score, anchor re-application after refine (`:609-613`) and shed propagation through the wave are exercised only end-to-end through `generate()`.
- Two fakes at two layers test the same service: `generation.service.spec.ts` (735 lines, 32 tests) drives the real `ValhallaEngine` over a fake `ValhallaHttp` that returns Valhalla JSON, so it is coupled to the wire format (`correlated_lat`, `way_id`, `outbound_reach`, five `as unknown as` casts); `test/unit/generation/generation-engine.spec.ts` (6 tests) drives the same service through `FakeRoutingEngine`. Wire mapping is already covered by `valhalla-engine.spec.ts` (14 tests).
- Pure policy sits in the api that could live in core: `pickViaEdge`, the edge-use and reach filters, snap-distance validation, `bearingAlreadySeen`, `projectOntoGeometry`, leg stitching. Bearing-exclusion semantics differ by tactic: exact `Set` membership in the fan and wave probe (`fan.ts:109, 135`), ±10° in the anchored wave (`generation.service.ts:589`).
- Duplicated arithmetic: `metersByBucket` at `:665-668` repeats `surfaceCompositionFromEdges` (`core/routing/surface.ts:104-111`) and is passed to `scoreCandidate` as a separate argument although `scoreCandidate` already receives `candidate.edges`; `costing` is recomputed per candidate (`:662`) though built once at `:216`.
- Quota accounting: `GenerationQuotaGuard` charges up front, `GenerationQuotaRefundInterceptor` refunds on throw or `failure.code === "invalid_input"`. Its comment says it refunds "when no routing work completed", but `all_bearings_excluded` returns before any engine call (`generation.service.ts:236`; the spec asserts zero calls at `:249`) and is still charged.

`RoutingEngine` itself is in good shape: an abstract class with five methods, one production Adapter (`ValhallaEngine`) and one test Adapter (`FakeRoutingEngine`), so a real Seam; nothing bypasses it (generation, `CuesService` and `SurfaceCompositionService` all inject it). Its leaks are the subject of opportunity 9.

Deletion test on `GenerationService`: delete it and the complexity reappears in every caller, so it earns its keep. But it is shallow over its own private methods: its Interface (`generate(request)`) is small, yet the only way to test any decision inside is through 17+ faked Valhalla round trips.

### Proposed Module and Interface

Keep ADR 0029's shape and finish it: the pipeline, including the per-candidate lifecycle and the tactic sequence, becomes a pure core Module that drives a small port. The NestJS service becomes the Adapter for that port plus telemetry and DTO mapping.

```ts
// packages/core/src/generation/pipeline.ts
export interface RoutingPort {
  locate(points: LocatePoint[], costing: Costing): Promise<LocatedPoint[]>;
  // One routed and traced candidate for a plan, or null when the engine finds no path.
  routeAndTrace(plan: CandidatePlan, costing: Costing): Promise<RoutedCandidate | null>;
  isochrone(center: Coordinate, costing: Costing, minutes: number): Promise<Polygon | null>;
}
// Thrown by the Adapter when the engine sheds load; the pipeline's one
// tactic table decides whether that fails the generation or ends a tactic.
export class RoutingBusy extends Error {}

export interface GenerationOutcome {
  candidates: ScoredCandidate[];           // already selected and deduped
  failure: GenerationFailure | null;       // the structured reason codes of ADR 0029
  engineCalls: number;                     // what the port was asked, cache hits excluded
  tactics: ("fan" | "isochrone" | "surface-wave")[];
}

export async function runGeneration(
  request: GenerationRequest,
  anchors: AnchorContext,          // the api still fills knooppunt anchors (ADR 0037)
  port: RoutingPort,
  options?: { concurrency?: number; maxWaveRounds?: number },
): Promise<GenerationOutcome>;

// Internal seams, exported for their own tests:
export function candidateLifecycle(plan, costing, port, ctx): Promise<ScoredCandidate | null>;
export function snapPlans(plans, located, policy: SnapPolicy): SnappedPlan[];
```

The api side shrinks to: `NodeNetworksService` fills anchors, a `RoutingEnginePort` Adapter implements `RoutingPort` over `RoutingEngine` (mapping `RoutingShedError` to `RoutingBusy`, owning the `through`/`break` and attribute-list request shapes), `runGeneration` runs, the service emits `ROUTE_GENERATION_COMPLETED` with `engineCalls` and maps to the DTO. Error policy per tactic becomes one table in core instead of eight `try` blocks.

### PR-sized slices

1. **Pure snap stage** (small). Move `pickViaEdge`, `BAD_EDGE_USES`, `MIN_EDGE_REACH`, `SURFACE_NUDGE_RADIUS_M`, snap-distance validation and `bearingAlreadySeen` into `core/generation/snap.ts` behind `snapPlans(plans, located, policy)`. Pick one bearing tolerance and apply it in the fan, the probe and the anchored wave. Pure tests replace faked `/locate` payloads.
2. **One surface aggregation** (tiny). `scoreCandidate` derives `metersByBucket` from `edges` through one core `surfaceMeters(edges)`; the api loop and the extra parameter go.
3. **Candidate lifecycle** (medium). `buildCandidate`/`scoreRouted` become `candidateLifecycle(plan, costing, port, ctx)` in core, driven by a `FakeRoutingPort` in tests. The refine/repair/keep-better decisions get their first direct tests.
4. **Tactic sequencing** (medium). `runGeneration` owns fan → isochrone → wave, the concurrency option and the shed table. `GenerationService` becomes the Adapter plus telemetry plus `toDto`. The refund interceptor switches from string-matching `failure.code` to `engineCalls === 0`, which also fixes the `all_bearings_excluded` charge.
5. **Tests converge** (small). `generation.service.spec.ts` keeps a handful of adapter tests over `FakeRoutingEngine`; the Valhalla-JSON fake and the 17-call-floor assertion move to the port Adapter's spec; `generation-engine.spec.ts` merges in.

### Risk

- Behaviour drift during the move is the main risk; the existing 32 end-to-end specs and the call-count assertions are the regression net and must stay green after every slice. The per-tactic shed semantics (rethrow in the fan, swallow in the wave, empty list in the probe) should be written down as the table *before* slice 4 so that whatever is preserved is preserved on purpose.
- `countCall` today counts cache hits as Valhalla calls; `engineCalls` from the port would not. The Prometheus series and the controller docs ("~10-25 calls") should say which they mean; the honest number is the one without cache hits.
- Concurrency is I/O policy; passing it as an option keeps core pure while the Adapter still decides the number.
- ADR 0029 is fulfilled, not contradicted: the ADR already says the pipeline is pure functions in core.

### Guard tests

- `candidateLifecycle`: a refined plan that scores worse than the original is discarded; a spur repair wins only when its score is higher; anchors are re-applied after refine; a `null` from `routeAndTrace` yields no candidate rather than a throw.
- `runGeneration`: with the fan returning survivors, `RoutingBusy` during the wave does not fail the generation; `RoutingBusy` during the fan does; `all_bearings_excluded` reports `engineCalls: 0`.
- The 17-call floor for Heading `any` (one locate plus eight route-and-trace pairs) holds on the port Adapter; a compass Heading gives 11.
- Snap: one tolerance; a via whose nearest edge is a driveway is nudged or dropped per policy, tested without an engine.
- Quota interceptor: an outcome with zero engine calls is refunded whatever its failure code.

---

## 3. One Module builds a public page's head and alternates

### Current shape

ADR 0017 (ccTLD locale split) and ADR 0025 (public route URL and SEO) define one rule set for a public page's canonical, hreflang pair, `x-default`, OpenGraph and robots. `apps/landing` has no Module that applies it; each page hand-assembles the head:

- `const sisterLocale: Locale = locale === "en" ? "nl" : "en"` appears **10 times** in 10 files (layout, `[section]/page`, `[section]/[slug]/page`, `r/[slugId]/page`, `u/[handle]/page`, developers, privacy, terms, `components/RegionalHubPage`, `components/Nav`).
- The `alternates.languages` block with `"x-default": "https://routess.com..."` appears **9 times** (`app/r/[slugId]/page.tsx:114-121`, `app/u/[handle]/page.tsx:43-50`, `app/components/RegionalHubPage.tsx:38-45`, `app/developers/page.tsx:36-41`, and five more). The `openGraph: { siteName: "routess", … }` block appears 9 times.
- A `BreadcrumbList` JSON-LD builder is hand-written **3 times** (`r/[slugId]/page.tsx:134-144`, `RegionalHubPage.tsx:51-61`, `[section]/[slug]/page.tsx:84-96`), and the `<Script type="application/ld+json">` block with its biome-ignore comment is repeated 4 times. `lib/json-ld.ts` is a 4-line escaping helper.
- **The sitemaps compute the same hreflang pairs through a second function**, `localizedAlternates(enPath, nlPath)` in `lib/sitemap-xml.ts:30-35`, which omits `x-default` while every page head includes it. Two implementations of one rule already disagree.
- Locale derivation is defined once (`localeFromHost`, `lib/i18n.ts:12-16`) and reached by two paths: 12 files read the `x-routess-locale` header through `getLocale()`, while the six route handlers (`robots.ts`, `sitemap.xml`, four `sitemaps/*.xml`) call `localeFromHost(h.get("host"))` directly. Each of those, and every page head, rebuilds ``const base = `https://${SELF_HOST[locale]}` ``.
- Section labels ("Compare/Vergelijk", "Guides/Gidsen") are written twice outside the dictionary (`[section]/page.tsx:13-34`, `[section]/[slug]/page.tsx:101-104`).
- Tests: six files under `lib/`; nothing covers metadata, hreflang output or `og.png`. `package.json` runs `bun test lib/`, so tests under `app/` would not run at all.

`RegionalHubPage` is the positive example on this surface: the two hub routes (`cycling-routes/[place]`, `fietsroutes/[plaats]`) are 17-line wrappers around one 220-line component that owns the cross-host redirect, slug normalisation, the thin-content gate and metadata. Its only leftover duplication is the hand-written head.

Deletion test: again there is nothing to delete; the rule lives in its copies. A change to the hreflang policy (say, adding a third ccTLD) touches 9 heads, 2 sitemap helpers and 6 handlers.

### Proposed Module and Interface

```ts
// apps/landing/lib/locale-context.ts
export function localeContext(): { locale: Locale; sister: Locale; selfBase: string; sisterBase: string };
// reads the proxy's header through getLocale(); route handlers call it too

// apps/landing/lib/seo.ts
export type PublicPage = {
  pathByLocale: Record<Locale, string>;      // { en: "/cycling-routes/ghent", nl: "/fietsroutes/gent" }
  title: string;
  description: string;
  indexable: boolean;                         // false -> robots noindex,nofollow, still rendered
  image?: string;
  type?: "website" | "article";
  breadcrumb?: { name: string; path: string }[];
};
export function alternatesFor(pathByLocale: Record<Locale, string>): { canonical: string; languages: Record<"en" | "nl" | "x-default", string> };
export function localizedPage(locale: Locale, page: PublicPage): { metadata: Metadata; jsonLd: object[] };

// apps/landing/app/components/JsonLd.tsx
export function JsonLd({ data }: { data: object[] }): JSX.Element;   // the one <Script> block
```

`lib/sitemap-xml.ts` calls `alternatesFor` for its hreflang pairs, so a head and a sitemap entry for the same path can only ever agree. The hub's redirect logic stays in `RegionalHubPage`; this Module only owns the head.

### PR-sized slices

1. **`localeContext()`** (small). Replace the 10 ternaries and the `base` rebuilds; switch the 6 route handlers to the header path. Pure refactor.
2. **`alternatesFor`** (small, one decision). Introduce it, use it from `sitemap-xml.ts`, and decide once whether sitemaps carry `x-default` (Google's documentation treats `x-default` in sitemaps as valid; today the pages say yes and the sitemaps say no). Record the choice in `docs/agents/seo.md`.
3. **`localizedPage`** (medium). Build `Metadata` for the 9 pages from it. Snapshot each page type's current `generateMetadata` output in both locales first (a `lib/seo.test.ts` fixture), then diff after the switch; the only intended differences are the ones slice 2 decided.
4. **`JsonLd` and `breadcrumbJsonLd`** (small). Replace the three builders and four script blocks.
5. **Dictionary** (tiny). Section labels move into `lib/content`.

### Risk

- Output is SEO-visible; the snapshot-first approach in slice 3 is the control. The pages stay dynamic (they read `headers()`), nothing about rendering mode changes.
- The landing test runner only sees `lib/`, which is where all of this lives, so coverage is natural.

### Guard tests

- `lib/seo.test.ts`: for each page type and both locales, canonical is on the self host; alternates include `en`, `nl` and `x-default` with `x-default` on `routess.com`; `indexable: false` yields `noindex,nofollow`; breadcrumb JSON-LD lists items in order with absolute URLs.
- `lib/sitemap-xml.test.ts`: the alternates emitted for a path equal `alternatesFor` for that path (same function, asserted once so a future "optimisation" cannot fork it again).
- `locale-context.test.ts`: a route handler and a page on the same host resolve the same locale.

---

## Next seven

4. **Landing API access Module.** Seven API fetch sites across `lib/route-api.ts`, `lib/profile-api.ts` and `lib/hub-api.ts`; `API_URL` declared three times; `internalHeaders()` (the #504 throttle bypass) passed by hand seven times, with the header-name string duplicated between landing and `apps/api/src/auth/guards/auth-aware-throttler.guard.ts:23-26`; `next.revalidate` set seven times in three literal tiers (60, 300, 3600) with no table tying them to ADR 0032. Error policy differs per call: the route sitemap throws on purpose ("a short sitemap tells search engines the missing routes are gone", `route-api.ts:85-88`) while `fetchIndexableProfiles` returns `[]` on any error and silently truncates the profiles sitemap; `fetchHubs` returns `[]` so an API blip makes `RegionalHubPage.tsx:83` answer `notFound()` for a live hub. Response types (`PublicRoute`, `PublicExternalRoute`, `PublicProfile`, `RegionalHub`) re-declare `packages/api-client` shapes; the activity literal is re-typed three times instead of using core's `RouteActivity`. **Deeper Module:** one server-only `lib/api.ts` with `apiGet<T>(path, { freshness: "visibility" | "hub" | "seed" | "sitemap", onMissing: "null" | "throw" })` owning base URL, internal header, revalidate tier and the 404/5xx policy; the header name moves to `@routess/api-client` so both sides import it. Guard tests: a 500 from the API makes a hub page throw (not 404) and a sitemap feed throw (not truncate).

5. **Account lifecycle Module.** The User `deletionStatus` state machine is open-coded in four services: `UsersService.remove` cascades through the ORM while `AdminService.softDeleteUser` uses raw SQL; the restore cascade `update "route" set "deleted_at" = null where "user_id" = ?` is copied at `users.service.ts:124`, `admin.service.ts:504` and `auth.service.ts:202` (and all three resurrect Routes the User had deleted individually before deleting the account); revive-on-login exists only for Google (`auth.service.ts:106-116`, ADR 0016), and from the code an email-only soft-deleted User cannot sign in to reach "cancel deletion" (`account-lifecycle.integration.spec.ts:129-136` sidesteps this with raw SQL and defers to coverage that does not appear to exist); `resolveDesiredRole` is copied word for word in `auth.service.ts:176` and `email-auth.service.ts:367` and applied on every Google login but only at email signup; neither soft-delete path revokes PersonalAccessTokens, and `PatBearerStrategy` has no explicit `deletedAt` check where `JwtStrategy` does (`session.service.ts:122`). **Deeper Module:** `users/account-lifecycle.ts` with `softDelete(userId, reason)`, `restore(userId)`, `requestErasure`, `cancelErasure` and a `completeSignIn(user)` hook both login paths call (revive plus role reconciliation), owning the Route and credential cascade. Admin moderation delegates to it. Guard tests: email login by a soft-deleted User revives and reaches cancel-deletion; a PAT is refused after its owner is soft-deleted; restore does not resurrect individually deleted Routes (or does, once decided and named).

6. **Route read model.** `@InjectRepository(Route)` or `em.count(Route)` appears in routes, collections, places, profiles, social, telemetry, users, admin and entitlements; raw SQL against `"route"` in admin (10 statements), profiles, route-library, users and auth. Owner Route statistics are computed four ways (route-library sums `distance::text::float8`, profiles sums `"distance"::float`, admin a subquery, entitlements `em.count`). The Indexable gate (SQL prefilter then `isRouteIndexable`) is re-implemented in `routes.service` (`publicListingWhere`), `profiles.findByHandle`, `profiles.findIndexable` (with a 5000-row ceiling), `regional-hubs` and `external-routes`, and the "ExternalRoutes count as public" spelling `isRouteIndexable({ visibility: "public", … })` appears three times. Two "public Routes of one owner" reads exist with different limits and orderings. `RouteLibraryService` is 28 lines and already the right Seam. **Deeper Module:** grow `route-library` into the Route read model (`ownerStats`, `publicByOwner`, `indexableCandidates`) that profiles, admin, entitlements, users and weekly-digest call; `weekly-digest` already does this through `RoutesService.findPublicListing`. Guard test: the architecture test from opportunity 1 extends to "only `routes/` and `route-library/` query the `route` table".

7. **RouteDraft store moves to web, next to RouteDraftEditor.** `packages/core/src/stores/routing.ts` (554 lines), `stores/route-draft-save.ts` (76) and `history/` (55) are consumed only by `apps/web` (one instantiation at `apps/web/src/stores/routingStore.ts:7`). `zustand` is a runtime dependency of core and the root barrel re-exports `./stores`, so the API, built unbundled, loads `zustand` at runtime for a store it never instantiates; landing and cli rely on tree-shaking without a `sideEffects` hint. ADR 0009 names `RouteDraftEditor` as the single seam over the store, but 13 call sites bypass it through the setter hooks `routingStore.ts:48-59` exports (`PlanPanel.tsx` uses nine, plus `AppShell`, `RoutingModal`, `useRouteDraftRehydration`). So "what is a valid RouteDraft transition" has two owners, core's reducers and the web editor. **Deeper Module:** move the three directories into `apps/web/src/features/routing/`, stop exporting raw setters, and make the editor the only Interface. ADR 0002 and ADR 0009 are unchanged; ADR 0009 becomes true. `apps/web/src/stores/routingStore.test.ts` (16 cases) already tests the store from outside, so it moves with it. Guard test: an import-boundary test that `apps/web/src` imports `routingStore` setters only from `features/routing/`.

8. **Wire shapes declared once.** Route detail is declared four times (`RouteResponseDto`, api-client `ApiRoute`, cli `RouteResponse`, landing `PublicRoute`); ExternalRoute three times with a drift already (`elevationGain?: number | null` in landing versus `number` in api-client); GenerationCandidate three times (`GenerationCandidateDto`, web `ApiCandidate`, cli `GenerationCandidate`, none in api-client); the Feature list three times (`apps/api/src/entitlements/features.ts` with 7 entries, core `PRO_GATED_FEATURES` with 5, api-client `ApiFeature` with 7). RoutingPreferences and Waypoint are the good cases: one core type, api DTO classes for validation, api-client re-exporting core. **Deeper Module:** response shapes as `interface`s in core (or api-client, treated as the contract) that the API DTO classes `implements`; landing and cli import rather than re-declare. Guard test: `tsc` does the work once `implements` is in place; a core test asserts `PRO_GATED_FEATURES ⊆ FEATURES` until the lists are one (see the #135 section).

9. **RoutingEngine Adapter emits classified edges; snap policy lives in core.** The Seam is real (two Adapters) but Valhalla leaks through it: `EngineCosting.costing_options` is `ValhallaCostingRequest["costing_options"]`; location `type: "break" | "through"` and `match: "snap" | "walk-or-snap"` are engine concepts; `LocatedEdge.use`/`surface` and `TracedEdge.surface`/`roadClass` are raw engine strings; `traceSurfaceEdges` (`routing.service.ts:11-31`) maps the Adapter's camelCase back into snake_case so core's `ValhallaSurfaceEdge` can read it; core's `BUSY_ROAD_WEIGHT` is keyed by Valhalla road-class strings (`scoring.ts:188-193`). ADR 0034 sanctions costing and surface classification in core, so this is scope, not a violation. **Deeper Module:** the Adapter returns classified edges (`SurfaceBucket`, a busy/quiet class, a usable/driveway flag); Valhalla strings end at `ValhallaEngine`; core scoring and the snap stage from opportunity 2 speak only domain terms; the snake_case round trip disappears. Guard tests already exist in `valhalla-engine.spec.ts`; they gain "classification happens here".

10. **One GPX Module.** Two writers (`core/utils/gpx.ts` `buildRouteGpx`, used by web, api and cli; `apps/api/src/users/data-export.service.ts:20-73` keeps its own `routeToGpx` with a different header and an added `<time>`), three readers (`core/seeding/gpx.ts` for EuroVelo, `apps/cli/src/gpx.ts` by regex "because core's reader lacks waypoint names and `routess:type`", `apps/web/.../GPXService.ts` by DOMParser), and XML escape/unescape copied about six times (core gpx, core seeding, cli, api data-export, api email, api unsubscribe, landing sitemap). **Deeper Module:** `core/gpx` with `buildRouteGpx` and one `parseGpx` returning `{ name, waypoints (with Type), tracks }` over an injectable XML reader so the browser, Bun and the API share it; the data export uses the shared writer. Guard tests: a round-trip test (build then parse yields the same Waypoints and Types); the two existing reader test files converge on it.

## Smaller items noted along the way

- `AdminService.softDeleteRoute` (`admin.service.ts:509-515`) sets `deletedAt` without emitting `ROUTE_DELETED`, which `RoutesService.remove` does; ADR 0013 telemetry undercounts admin deletions.
- `AdminProService.revoke` (`admin-pro.service.ts:136-160`) writes `entitlement` rows with raw SQL, bypassing `EntitlementsService`; see the #135 section.
- `GenerationQuotaRefundInterceptor` refunds on a failure-code string, so `all_bearings_excluded` is charged with zero engine calls; opportunity 2, slice 4.
- `packages/core/src/utils/routeGeneration.ts` (249 lines) is not RouteGeneration: it holds smart-waypoint selection and lazy densify for RouteDrafts and GPX import, used by web only. The filename collides with the CONTEXT term whose "Avoid" list exists to prevent exactly that. Rename (for example `waypointSelection.ts`).
- `NodeNetworksService` lives in `generation/` but is provided and exported by `RoutingModule`, makes HTTP calls outside `ValhallaHttp` with its own timeout helper, and records no `provider_calls_total` (ADR 0032 item 8).
- `CacheService.getOrSet` takes only a fixed TTL, so `CuesService` builds its own key (without a version tag) and does raw get/set; add a result-dependent TTL and a version to every key.
- Geometry duplicates inside core: `toRadians` ×3, angular delta ×4, nearest-vertex scan ×3 (while `navigation/path.ts` `projectOntoPath` already exists), `staticMapPreview.decimatePoints` next to `geospatial.downsampleCoordinates`; the polyline-5 encoder is copied into `apps/landing/scripts/capture-screens.ts`; the share-link v1 encoder exists in web (`shareUtils.ts`), landing (`demo-routes.ts`) and that script.
- Dead or conflicting types in `core/types/index.ts`: `StorageAdapter` and `Platform` (ADR 0010 remnants, zero users), `MapStyle = "standard" | "satellite"` (unused, and in conflict with `MAP_STYLES` in `preferences/user-preferences.ts`); `ACTIVITIES` re-declares `ROUTE_ACTIVITIES`.
- `formatDistance` exists in core (used only by landing), in web `lib/units.ts` (unit-aware), locally in two admin routes, and cli has its own `formatDuration`; one unit-aware core `formatting` would serve all four.
- Landing pricing copy hardcodes "5 saved routes", "3/day" and "50/day" (`lib/content/en.ts:135-146`); the saved-route cap is a core constant and the generation tiers are runtime config, so the copy can drift silently. `GET /billing` already returns both.
- The `AuthenticatedUser` literal is built twice (`jwt.strategy.ts:61-70`, `pat-bearer.strategy.ts:47-57`).
- Core's `provider_unavailable` failure code is never emitted by the API; only web and cli branch on it.
- Positive example worth copying: `core/seeding` is a clean Seam with five real Adapters behind `seedAdapterByKey`; its one leak is `toerisme-vlaanderen.ts:61` re-implementing `stitch.ts`'s nearest-endpoint search.

---

## #135 Payments and entitlements v1: where entitlements live

Design only; no billing code is proposed. ADR 0039 and 0040 decided the model (a Pro year pass through Stripe Checkout, Plans and Entitlements, `can()`, admin audit) and the gates have been live behind `BILLING_ENABLED` since 2026-10-13. #135 is still open, so this section answers the brief's question: given the architecture above, where should entitlements live, and what of #135's acceptance criteria still needs a home.

### What exists

```
                 vocabulary                        decision                         writers
┌──────────────────────────────┐   ┌───────────────────────────────────┐   ┌──────────────────────────┐
│ core  PRO_GATED_FEATURES (5) │   │ apps/api/src/entitlements         │   │ billing webhook          │
│       PRO_GATE_MESSAGES      │   │   EntitlementsService             │◄──┤   extendPlanGrant        │
│       proGateOf, ProGateDetails│ │     can / assertCan               │   │ billing OG grant         │
│ api   FEATURES (7)           │──►│     unlockedFeatures              │◄──┤   extendPlanGrant        │
│       PLAN_FEATURES matrix   │   │     savedRouteAllowance           │   │ admin grant / extend     │
│ api-client ApiFeature (7)    │   │     saveWithinRouteAllowance      │◄──┤   setPlanGrant/extend    │
└──────────────────────────────┘   │     planStatus, quotaTier         │   │ admin revoke             │
                                   │     setPlanGrant, extendPlanGrant │ ✗─┤   raw SQL in admin-pro   │
                                   │   plan-status.ts (shared SQL)     │   │ ops "manual" comps       │
                                   │   features.ts, grant-length.ts    │ ✗─┤   SQL out of band        │
                                   └───────────────────────────────────┘   └──────────────────────────┘
                                                      │
                 readers: web (GET /billing → features → ProLock), cli (proGateOf), admin (PLAN_KIND_SQL)
```

Gate sites today, eight of them, in three mechanisms:

| Feature | Where the gate sits | Mechanism |
|---|---|---|
| `node_network_generation` | `generation/node-network-generation.guard.ts` (before the quota guard) | Feature, guard |
| `navigation` | `routing/routing.controller.ts:75`, first line of the handler | Feature, controller |
| `personal_access_tokens` (mint) | `auth/personal-access-tokens.controller.ts:51` | Feature, controller |
| `personal_access_tokens` (use) | `auth/strategies/pat-bearer.strategy.ts:45`, every PAT request | Feature, auth strategy |
| `collections` (create, add members) | `collections/collections.service.ts:79, 154`, depends on mutation content | Feature, service |
| `unlimited_saved_routes` | `routes/route-writer.ts` via `saveWithinRouteAllowance` (count + insert under the User row lock) | Allowance, inside the writer's transaction |
| `route_generation` quota | `generation/generation-quota.guard.ts` + refund interceptor, keyed by `quotaTier` | Daily quota, guard with Redis counter |
| admin view | `admin/admin-pro.service.ts:87` | read only |

Coverage is good: `entitlements`, `pro-gates`, `billing`, `admin-pro` and `payments-migration` integration specs, plus unit specs for the quota guard, the interceptor, the Stripe provider, grant length and `RouteWriter`.

### Where the decision lives

**In the API, in `entitlements/`, as it is.** `EntitlementsService` is the one Module that answers "may this subject use this Feature now" and "which Plan is in effect", and ADR 0039's consequence ("every later gate is a one-line `can()` call") is already the Interface callers use. It passes the deletion test: remove it and the Plan resolution (stored Plan, running Pro grants, per-Feature grants, billing-off bypass) reappears in eight callers. Keep it the only reader of `user.plan` and the `entitlement` table, with `plan-status.ts`'s shared SQL fragments as the sanctioned second path for the admin read model (ADR 0040's "no second Plan mechanism"). One current exception to fold in: `BillingService.status()` reads the OG grant row with its own SQL (`billing.service.ts`, the `og-grant` select); `planStatus` can return `ogGrantExpiresAt` and the billing module stops knowing the table.

Why not elsewhere:

- **Not in the User entity.** `user.plan` is a stored comp, a cache of one input; the Plan in effect needs the grants, and the entities are plain data records throughout this codebase.
- **Not in a decorator or policy layer.** ADR 0036 measured that for guard stacks and found it renames rather than concentrates; the same holds for `@RequiresFeature("navigation")` over eight heterogeneous sites.
- **Not in web or cli.** They render the API's answer (`features` from `GET /billing`, `proGateOf` on a 403) and never decide. `featureLockedIn` is the right shape: unknown or billing-off locks nothing, and the API enforces either way.
- **Not in core beyond vocabulary.** Core has no database; it owns the names, the messages and the wire shape of a gate, which is what web and cli need.
- **Not in the billing module.** Billing turns money into Entitlement rows; it does not decide what a row unlocks. The `BillingProvider` Seam has one Adapter (Stripe) and is therefore hypothetical today; that is fine because the null case (billing off) is handled by the factory, not by a second Adapter, and a subscription or a second provider later would be a new Adapter writing the same rows.

### Where writes live: one writer

Today the `entitlement` table has five writers. Three go through the Module (`extendPlanGrant`, `setPlanGrant`); two do not: `AdminProService.revoke` writes `update "entitlement" … / insert … on conflict … / update "user" set "plan"` itself, and `manual` comps are SQL run by hand. Revocation semantics (rows stay, marked deleted; an `admin` row ending now; stored Plan reset) therefore live outside the Module that defines what a grant means.

Proposed Interface addition, no new concepts:

```ts
// EntitlementsService, write side, all taking the caller's transactional em
setPlanGrant(em, { userId, plan, source, expiresAt }): Promise<void>;      // exists
extendPlanGrant(em, { userId, plan, source, from, length }): Promise<Date>; // exists
revokePlan(em, userId, now): Promise<{ revokedSources: EntitlementSource[]; storedPlanCleared: boolean }>; // new: admin-pro's SQL moves here
grantFeature(em, { userId, feature, source, expiresAt }): Promise<void>;    // new: the "manual" comp as a script calling this
```

Rule: `insert into "entitlement"` and `update "entitlement"` appear in `entitlements/` only. Billing and admin become two real Adapters at the write Seam, which is what makes it a Seam.

### Where the vocabulary lives: one list

The Feature list is declared three times and must agree by hand: `FEATURES` (7, api), `PRO_GATED_FEATURES` (5, core; the Pro-only subset), `ApiFeature` (7, api-client). Move `FEATURES` and the `Feature` type to `@routess/core` next to `pro-gates.ts`, derive `ApiFeature` from it, and let `PLAN_FEATURES` (which Features each Plan includes) stay in the API: the names are vocabulary, the matrix is policy, and CONTEXT.md already says "the code and config hold that mapping, not the database". `PRO_GATED_FEATURES` then becomes a guard test (`every Feature not in PLAN_FEATURES.free is in PRO_GATED_FEATURES and vice versa`) until it can be derived outright.

### Where a gate sits: a placement rule

The eight sites use three mechanisms, and that is correct rather than inconsistent, because they gate three different things. Writing the rule down keeps the next gate from landing in the wrong place:

- **A Feature that is an endpoint** (navigation cues, PAT minting, knooppunt generation): `assertCan` as a guard or the handler's first line, before any quota is charged. Guards stay explicit per ADR 0036.
- **A Feature that depends on the mutation's content** (collections: only *new* memberships need Pro): `assertCan` inside the service, next to the branch that knows.
- **An allowance over owned rows** (saved Routes): inside the writer's transaction under the User row lock, through `saveWithinRouteAllowance`, so the count and the insert cannot race. This is why it lives in `RouteWriter`, the one place a Route is created (ADR 0011 amendment), and why "save a copy" and GPX import get it for free.
- **A daily quota on a paid provider** (generation): a guard that charges by `quotaTier` plus a refund interceptor, with the Redis counter from ADR 0032.
- **A credential's standing** (PAT use on free): in the auth strategy, so every endpoint is covered without a per-endpoint gate. This is the one site that runs a Plan read on every request; acceptable now, and if it ever shows in latency the fix is a short-TTL Redis cache of `planStatus` *inside* `EntitlementsService`, which is possible only because it is the single decision Module.

The web's rule stays: never decide, only render `features`, and treat a 403 with `proGateOf` as the truth when the cached status was stale (`useProGateToast` already does this).

### #135's open acceptance criteria and their home

- *"Users can upgrade/manage/cancel billing through Stripe."* Upgrade exists (`POST /billing/checkout`). Manage and cancel do not apply to a non-renewing pass (ADR 0039: nothing renews, no Stripe Customer, no portal); the billing settings page shows Plan, expiry and the OG grant. If a subscription is ever added it is a new `BillingProvider` Adapter plus a `BillingEvent` kind that calls `extendPlanGrant` on renewal and `revokePlan` on cancellation; the Entitlement model does not change.
- *"API is source of truth for entitlements."* Done, and the three seams above keep it so.
- *"Payment webhook failures are visible and recoverable."* Partly. A bad signature answers 400 so Stripe retries and shows it; a duplicate is acknowledged; an orphaned payment (User gone) is stored with `user_id` null and logged for a manual refund. What is missing is a durable, visible record outside logs. The home that fits ADR 0013 and 0014: `BillingService.handleWebhook` emits a domain event with its `WebhookOutcome` (`applied | duplicate | ignored | orphaned | invalid`), the telemetry listener turns it into `billing_webhook_total{outcome}` on the existing Prometheus endpoint, and the admin metrics page lists orphaned `payment` rows (already in the table) with the Stripe event link ADR 0040 already builds. No new table.
- *"Open-source/self-host story is not muddied."* Done: `BILLING_ENABLED=false` short-circuits `can()` to true and the billing routes to 503.
- *"Entitlement checks in API and web."* Done; the web's locks are a projection of `features`.

### Guard tests for the entitlements seams

- Architecture test (same style as opportunity 1): SQL touching `"entitlement"` appears only under `apps/api/src/entitlements/`; `user.plan` is read only there and in `plan-status.ts` consumers.
- `admin-pro.integration.spec.ts` keeps its revoke cases and they pass unchanged after `revokePlan` moves in.
- A core test: `PRO_GATED_FEATURES` equals `FEATURES` minus `PLAN_FEATURES.free`, until the lists are one.
- `pro-gates.integration.spec.ts` gains one case per mechanism in the placement table, so a new gate added in the wrong place (for example, a quota check after the engine was called, or an allowance check outside the writer's transaction) has a named test to extend.
- Billing webhook outcomes: each `WebhookOutcome` increments its counter once; an orphaned payment appears in the admin listing.

---

## Method

Four surfaces were walked with the `improve-codebase-architecture` skill's process: read `CONTEXT.md` and the ADRs for each area, then explore for friction (bouncing between many small Modules to understand one concept, Interfaces as complex as their implementation, pure functions extracted for testability while the bugs hide in how they are called, Seams that leak). Counts were taken with `grep` and `wc` at `a2db8b98`; file and line references are from that commit. Nothing was executed: no servers, database or browser. Where a finding depends on runtime behaviour (the populate-versus-filter question, the email-login revive gap, the two access drifts) it is marked as to-be-confirmed and the confirming test is named.
