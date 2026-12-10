# Product events

The canonical taxonomy of **ProductEvents** for Routess. ProductEvents are behavioural events ("a user did X at moment T") sent to self-hosted Umami. They are distinct from operational metrics (Prometheus) and business analytics (Postgres aggregates) — see ADR-0019 for why they live in their own pillar, and ADR-0020 for the privacy model.

The typed source of truth is **`apps/web/src/lib/analytics/events.ts`**. This document explains the *why* of each event and the rules around firing them. The two must agree; adding an event requires extending both in the same PR.

## Rules

### Naming
- `<object>_<verb_past>` in snake_case: `route_created`, `gpx_imported`, `auth_wall_hit`.
- Past tense ("the user has done X by the time we fire").
- Object first, verb last — sorts cluster related events together in Umami's UI.

### Firing
- **All events fire from the web client** via `trackEvent()` (see ADR-0019). The API does not fire ProductEvents in v1.
- Fire on **discrete user intent**, never inside `useEffect` cleanups, scroll handlers, or render-time.
- Events corresponding to a server-truth domain event (e.g. `route_created` ↔ API's `route.created`) fire from the web after the API call returns 2xx. The sub-second tab-close-between-success-and-fire loss is acceptable.

### Common context (auto-attached by `trackEvent()`)
Every event automatically carries:
- `signed_in: boolean`
- `user_id_hash?: string` (when signed in; pseudonymous server-salted SHA-256 of the user ID — see ADR-0020)
- `anon_id: string` (random per-device UUID in `localStorage["routess.anon_id"]`, present signed in or out; see below)
- `app_version?: string`
- `locale: string`
- `theme: "light" | "dark"`
- `units_preference: "km" | "mi"`

Per-event property tables below list only the *event-specific* properties on top of the common context.

### Property allow-list and forbid-list
**Allowed** (in addition to the common context above):
- Counts and bounded measurements: `waypoint_count`, `distance_m`, `tag_count`, `step_number`, …
- Categorical results: `result`, `failure_reason`, `provider`, `creation_source`, …
- Bounded enums: `activity`, `privacy`, `route_type`, `surface_type`, `heading`
- Bucketed numerics: `url_length_bucket`, `duration_ms_bucket`, `target_distance_m_bucket`, …
- Booleans: `is_first_route`, `had_names`, `route_was_saved`, …

**Forbidden** (never put these on an event):
- Email, name, raw `user_id`, route ID, lat/lng coordinates, IP address
- Route name, route description, tag text, free-text user input
- Session IDs, JWT contents
- Anything that fingerprints when combined (e.g. exact `created_at` second-precision + exact `distance_m` to the metre)

When in doubt, bucket the numeric and drop the identifier.

### Country, device, browser, OS, referrer
Umami captures these automatically from the request. Do not duplicate them as event properties.

## Auth / signup funnel

| Event | When | Properties |
|---|---|---|
| `user_registered` | First-ever successful login for a user | `provider: "google" \| "email"` |
| `user_logged_in` | Every successful login (including the first) | `provider: "google" \| "email"` |
| `user_logged_out` | User clicks logout | — |
| `auth_wall_hit` | Sign-in prompt shown because an action requires auth | `action_attempted: string` (now only `"view_social"`) |
| `signup_started` | User clicks any sign-in / sign-up CTA | `entry_point: SignInEntryPoint` (e.g. `"auth_wall"`, `"device_routes"`) |

`user_registered` and `user_logged_in` both fire on a first-time login — `_registered` is the funnel signal, `_logged_in` is the recurring engagement signal.

**`user_registered` reads server truth.** The client cannot tell a first login from a repeat one, so `AuthResponseDto.isNewUser` carries it and the web fires the event only when it is true. Anything that mints an account must set it: Google auth sets it when it creates the `User`, and the email path sets it on `verify-email` (the step that creates the account), never on `login-email`.

**`auth_wall_hit`** fires from a mount effect in `SignInGate`, not during render, so a re-render of the surrounding panel cannot double-count it.

**Only where an account is truly needed.** Saving works on the device (see LocalRoutes below), so the library, Discover and saving a GPX import no longer gate signed-out users: the empty library offers planning with a quiet sign-in link (`entry_point: "library_empty"`), and Discover's empty state offers planning. `view_library` and `view_discover` no longer fire after this change, so a drop in `auth_wall_hit` from then on is the walls coming down, not fewer visitors. Social (following, the feed) still needs an account and keeps its wall.

**`signup_started` excludes `session_ended`.** Logout and account deletion also land the user on the sign-in screen, but that is the end of a session rather than the start of a signup; counting it would inflate the top of the funnel with people who just left. `SignInEntryPoint` (in `apps/web/src/lib/app-events.ts`) is the bounded set of entry points, and `trackSignInEntry()` is the single fire site.

## First run and activation

| Event | When | Properties |
|---|---|---|
| `first_run_action_chosen` | User picks a starting path from the first-run action bar over the empty map | `choice: "generate" \| "import" \| "draw"` |
| `route_draft_started` | A draft goes from zero to one waypoint | `creation_source: "manual" \| "generated" \| "imported"` |

The action bar shows only on mobile, in the Plan context, while there are no waypoints and the user has not dismissed it (`apps/web/src/components/FirstRunActions.tsx`). `"generate"` opens the loop generator and dismisses the bar permanently (per-device, `firstRunActionsDismissed` in the settings store). `"draw"` swaps the buttons for a tap hint and is deliberately *not* persisted, so a reload offers both paths again.

There is no matching `first_run_actions_shown` event: firing on render would break the discrete-intent rule above, and the bar's visibility is derivable from the absence of `route_draft_started`.

**`route_draft_started` is the only signal that a signed-out user tried to plan anything.** A guest who drops waypoints, gets a route and leaves without saving produces no other event (saving, even on the device, fires `route_created`). Without this, "never activated" cannot be split into *never tried* (a discovery problem) and *tried but didn't save* (an auth-wall or value problem).

Fired once per draft from `addWaypoint` in `apps/web/src/features/routing/RouteDraftEditor.ts`, on the 0 to 1 transition only. Not per waypoint: that would be a firehose and would make session counts meaningless. `loadWaypoints` (GPX import, opening a saved route) deliberately does not fire it, since neither is the user starting to plan.

## Route lifecycle

| Event | When | Properties |
|---|---|---|
| `route_created` | API `POST /routes` returns 2xx, or a new LocalRoute is saved on the device | `waypoint_count`, `distance_m`, `elevation_gain_m`, `has_description`, `activity`, `privacy`, `tag_count`, `is_first_route`, `creation_source: "manual" \| "generated" \| "imported"`, `storage: "account" \| "device"` |
| `local_route_saved` | A signed-out user saves on the device (new or updating the LocalRoute the draft came from) | `waypoint_count`, `distance_m`, `activity`, `creation_source`, `is_update`, `local_route_count` |
| `local_routes_claimed` | After sign-in (or a resumed session) moves this device's LocalRoutes into the account; not fired when the device holds none | `claimed_count`, `left_on_device_count`, `hit_route_limit` |
| `route_updated` | API `PATCH /routes/:id` returns 2xx | `changed: string[]` (e.g. `["name", "tags"]`) |
| `route_deleted` | API `DELETE /routes/:id` returns 2xx | — |
| `route_loaded_into_editor` | Saved route opened into the editor | `creation_source: "manual" \| "generated" \| "imported" \| "unknown"` |

**Saving without an account.** A signed-out user saves a **LocalRoute** on the device instead of hitting a sign-in wall. A new LocalRoute fires `route_created` with `storage: "device"` (`visibility` is always `"private"`, `is_first_route` counts LocalRoutes on the device), so draft→saved counts every save whether or not the person has an account; split by `storage` to see the account share. `local_route_saved` fires on every device save, updates included, and is the device-only signal. Saving again after opening or saving a LocalRoute updates it in place (`is_update: true`) and does not fire `route_created` again. A signed-out GPX import with **Save to library** saves a new LocalRoute too (`gpx_imported` with `target: "library"`, then `route_created` with `storage: "device"` and `creation_source: "imported"`, then `local_route_saved`); it never updates the LocalRoute the draft is bound to.

**Claiming on sign-in.** Signing in on a device that holds LocalRoutes replays each one (oldest first) as `POST /routes` with its device id as `clientRef`; the API returns the existing Route for a `clientRef` it has seen, so a retry, a second tab or a later sign-in never duplicates. Claimed Routes are always private, whatever the account's default visibility. A claimed Route fires no second `route_created` (it was counted when saved on the device); `local_routes_claimed` reports the batch. The free saved-Route cap can stop a claim part-way (`hit_route_limit: true`); the rest stay on the device. Device routes never reach the server before this claim, which only runs signed in. A first save on the device turns the save modal into a sign-up offer ("keep this route on your phone too"), whose CTAs carry `entry_point: "local_save_prompt"` on `signup_started`.

`creation_source` on `route_created` reads the RouteDraft's `creationSource` field (#136): `"generated"` for drafts born from a confirmed GenerationCandidate, `"imported"` for GPX-imported drafts, `"manual"` otherwise. `route_loaded_into_editor` derives it from the saved Route's Provenance (`generation` → `generated`, `gpx-import` → `imported`, else `manual`).

## Import / export / share

| Event | When | Properties |
|---|---|---|
| `gpx_imported` | After successful GPX parse, before the route lands in its target | `waypoint_count`, `distance_m`, `had_names`, `source: "file_upload" \| "drag_drop" \| "url"`, `target: "draft" \| "library"` |
| `gpx_exported` | After GPX blob download triggered | `waypoint_count`, `distance_m`, `route_was_saved` |
| `route_share_link_copied` | Share URL successfully copied to clipboard | `route_was_saved`, `url_length_bucket: "short" \| "medium" \| "long"` |
| `route_share_link_opened` | A shared route URL is loaded on the receiving end | — |

`route_share_link_opened` is deferred — call site not yet wired (need to identify the receiver-side load path).

## Route generation (feature pending — #136)

| Event | When | Properties |
|---|---|---|
| `route_generation_started` | User submits the generation form | `activity`, `route_type`, `target_distance_m_bucket`, `surface_type`, `heading` |
| `route_generation_succeeded` | Candidate(s) returned | `activity`, `route_type`, `candidate_count`, `duration_ms_bucket`, `delta_from_target_pct_bucket` |
| `route_generation_failed` | Generation failed | `activity`, `route_type`, `failure_reason: "no_route_found" \| "timeout" \| "provider_error" \| "invalid_input" \| "quota_exceeded"` |

A generated route that gets *saved* fires `route_created` with `creation_source: "generated"` — there is no separate `route_generation_accepted`.

## Library

| Event | When | Properties |
|---|---|---|
| `library_searched` | Search input settled (1s debounce) or explicit submit | `query_length_bucket`, `result_count_bucket` |
| `library_filtered` | Filter applied | `filter_type`, `result_count_bucket` |
| `route_favourited` | Heart toggled on a route | `favourite` (new state) |

`library_searched` must not fire on every keystroke — debounce at the input layer.

## Discover

| Event | When | Properties |
|---|---|---|
| `discover_opened` | Discover panel opened (nav tab or command palette) | — |
| `discover_filtered` | Activity or distance filter applied in Discover | `filter_type` |
| `discover_route_opened` | Discover card clicked through to the public route page | `activity`, `has_place`, `result_count_bucket` |

Viewport moves deliberately do not fire events — panning is continuous, not discrete intent, and request volume already shows up in operational metrics.

## Collections

| Event | When | Properties |
|---|---|---|
| `collection_created` | Collection created from the library panel | `visibility` |
| `collection_deleted` | Collection deleted (after confirm) | — |
| `collection_share_link_copied` | Share link copied to clipboard | `visibility` (after any auto private→unlisted flip) |

Membership changes (add/remove/reorder) are deliberately not events — too noisy, and `collection_created` + route counts in Postgres answer the adoption question.

## Payment (Pro year pass — #135, ADR 0039)

| Event | When | Properties |
|---|---|---|
| `payment_started` | Checkout Session created, right before the redirect to Stripe Checkout | `plan: "pro"`, `offer: "pro_year_pass"`, `is_extension: boolean` |
| `payment_completed` | `/upgrade?checkout=success` loads (the success-return URL from Stripe) | `plan: "pro"`, `offer: "pro_year_pass"` |
| `payment_cancelled` | `/upgrade?checkout=cancelled` loads (the cancel-return URL from Stripe) | `plan: "pro"`, `offer: "pro_year_pass"` |

The pass is a one-off payment, so there is no billing `interval`. `is_extension` is true when the User already had Pro when they started checkout (buying again extends from the current expiry); it answers the renewal question without a separate event.

`payment_completed` fires web-side, not from the Stripe webhook. The webhook is the source of truth for entitlement state in the DB; ProductEvents only need the UI moment. Tab-close-before-return is acceptable loss for v1 (reconcile from Stripe if needed). The return page fires each event once per page load, guarded against React StrictMode's double mount, like `auth.verify-email`.

Hitting the generation quota shows as `route_generation_failed` with `failure_reason: "quota_exceeded"`; a sign-in from that prompt carries `entry_point: "generation_quota"` on `signup_started`.

## Free-Plan limits (ADR 0039)

| Event | When | Properties |
|---|---|---|
| `saved_route_limit_hit` | A signed-in free User at the saved-Route cap presses something that saves a Route (Save on an unsaved draft, Duplicate, saving a shared Route, or the API refusing a save) | `limit` |
| `generation_quota_hit` | A signed-in free User's generation is refused by the daily quota (the 429 offers Pro, not sign-in) | `limit` |

Both fire from the press, never on render, and only for signed-in free Users, so `user_id_hash` is always set. The admin metrics page counts distinct `user_id_hash` per day for each and matches them to Payments (by hashing each payer's id) to report how many bought Pro within 7 days of their first hit. `generation_quota_hit` fires alongside `route_generation_failed` with `failure_reason: "quota_exceeded"`, which still counts every quota hit including anonymous ones.

## Onboarding (feature pending)

| Event | When | Properties |
|---|---|---|
| `onboarding_step_completed` | User advances past a step | `step_number`, `step_name` |
| `onboarding_skipped` | User skips a step | `step_number`, `step_name` |
| `onboarding_completed` | Final step reached | — |

## Events explicitly NOT in this taxonomy

- `waypoint_added` / `waypoint_removed` / `waypoint_dragged` — too noisy. The eventual `route_created` with `waypoint_count` answers the same questions.
- `map_clicked`, `panel_opened`, `drawer_toggled` — UX debug noise. Use session recordings if/when added.
- Anything firing inside `useEffect` cleanups, scroll handlers, or render-time.

## Process for changing the taxonomy

- **Add an event**: extend the discriminated union in `apps/web/src/lib/analytics/events.ts`, add a row in this doc, fire it from the appropriate web call site. Single PR.
- **Rename an event**: breaking for any existing Umami dashboard. Fire both names for one release, then remove the old name.
- **Add a property**: extend the type in `events.ts`. No migration needed.
- **Remove a property**: dashboards depending on it silently return empty in Umami. Treat as a breaking change for any consumer; coordinate before removing.

## Anonymous id and cross-session identity

Umami's own visitor ID rotates daily, so on its own a guest who plans on day 1 and signs up on day 2 is two unrelated visitors. `anon_id` (`apps/web/src/lib/analytics/anonymous-id.ts`) fixes that: a random UUID minted on the first event once analytics is allowed, kept in `localStorage`, and attached to every event.

- **Counting anonymous users**: distinct `anon_id` on events with `signed_in = false`, e.g. guests who fired `route_draft_started` or `local_route_saved`.
- **Merging into the user hash**: signed-in events carry both `anon_id` and `user_id_hash`, so the first `user_registered` / `user_logged_in` on a device links its whole anonymous history to the account. Map `anon_id → user_id_hash` from any event that has both.
- **Rotation**: sign-out, account deletion and the analytics opt-out delete it. A shared device does not chain the next person to the previous account, and an opted-out device keeps no identifier.
- **Erasure**: `AnalyticsErasureService` deletes the user's hashed events plus every event whose `anon_id` appeared on one of them (ADR-0020).

A guest who never signs in on any device stays an `anon_id` only; one person on two devices is two `anon_id`s until they sign in on both.
