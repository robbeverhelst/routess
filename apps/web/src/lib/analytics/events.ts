// Canonical ProductEvent taxonomy. The discriminated union below is the
// source of truth for event names and properties; see docs/agents/product-events.md
// for the rationale and ADRs 0019/0020 for the architectural decisions.
//
// Naming convention: <object>_<verb_past> in snake_case. Properties are
// snake_case. Adding an event: extend the union and add a row to the doc.

import type { RouteActivity, RouteVisibility } from "@routess/core";

type EmptyProps = Record<string, never>;

export type AuthProvider = "google" | "email";
export type CreationSource = "manual" | "generated" | "imported";
export type RouteStorage = "account" | "device";
export type RouteType = "loop" | "a-to-b";
export type SurfaceType = "paved" | "mixed" | "unpaved";
export type GenerationHeading = "any" | "north" | "east" | "south" | "west";

export type ProductEvent =
	// Auth / signup funnel
	| { name: "user_registered"; properties: { provider: AuthProvider } }
	| { name: "user_logged_in"; properties: { provider: AuthProvider } }
	| { name: "user_logged_out"; properties: EmptyProps }
	| { name: "auth_wall_hit"; properties: { action_attempted: string } }
	| { name: "signup_started"; properties: { entry_point: string } }

	// First run
	| { name: "first_run_action_chosen"; properties: { choice: "generate" | "import" | "draw" } }
	| { name: "route_draft_started"; properties: { creation_source: CreationSource } }

	// Route lifecycle
	| {
			name: "route_created";
			properties: {
				waypoint_count: number;
				distance_m: number;
				elevation_gain_m: number;
				has_description: boolean;
				activity: RouteActivity | null;
				visibility: RouteVisibility;
				tag_count: number;
				is_first_route: boolean;
				creation_source: CreationSource;
				// "device": saved on this device without an account (a LocalRoute).
				storage: RouteStorage;
			};
	  }
	| {
			name: "local_route_saved";
			properties: {
				waypoint_count: number;
				distance_m: number;
				activity: RouteActivity | null;
				creation_source: CreationSource;
				is_update: boolean;
				local_route_count: number;
			};
	  }
	| {
			name: "local_routes_claimed";
			properties: { claimed_count: number; left_on_device_count: number; hit_route_limit: boolean };
	  }
	| { name: "route_updated"; properties: { changed: string[] } }
	| { name: "route_deleted"; properties: EmptyProps }
	| { name: "route_loaded_into_editor"; properties: { creation_source: CreationSource | "unknown" } }

	// Import / export / share
	| {
			name: "gpx_imported";
			properties: {
				waypoint_count: number;
				distance_m: number;
				had_names: boolean;
				source: "file_upload" | "drag_drop" | "url";
				target: "draft" | "library";
			};
	  }
	| {
			name: "gpx_exported";
			properties: { waypoint_count: number; distance_m: number; route_was_saved: boolean };
	  }
	| {
			name: "route_share_link_copied";
			properties: { route_was_saved: boolean; url_length_bucket: "short" | "medium" | "long" };
	  }
	| { name: "route_share_link_opened"; properties: EmptyProps }

	// Route generation (#136)
	| {
			name: "route_generation_started";
			properties: {
				activity: RouteActivity;
				route_type: RouteType;
				target_distance_m_bucket: string;
				surface_type: SurfaceType;
				heading: GenerationHeading;
			};
	  }
	| {
			name: "route_generation_succeeded";
			properties: {
				activity: RouteActivity;
				route_type: RouteType;
				candidate_count: number;
				duration_ms_bucket: string;
				delta_from_target_pct_bucket: string;
			};
	  }
	| {
			name: "route_generation_failed";
			properties: {
				activity: RouteActivity;
				route_type: RouteType;
				failure_reason: "no_route_found" | "timeout" | "provider_error" | "invalid_input" | "quota_exceeded";
			};
	  }

	// Library
	| { name: "library_searched"; properties: { query_length_bucket: string; result_count_bucket: string } }
	| { name: "library_filtered"; properties: { filter_type: string; result_count_bucket: string } }
	| { name: "route_favourited"; properties: { favourite: boolean } }

	// Collections
	| { name: "collection_created"; properties: { visibility: RouteVisibility } }
	| { name: "collection_deleted"; properties: EmptyProps }
	| { name: "collection_share_link_copied"; properties: { visibility: RouteVisibility } }

	// Discover
	| { name: "discover_opened"; properties: EmptyProps }
	| { name: "discover_filtered"; properties: { filter_type: "activity" | "distance" } }
	| {
			name: "discover_route_opened";
			properties: { activity: RouteActivity | null; has_place: boolean; result_count_bucket: string };
	  }

	// Social (issue #245)
	| { name: "profile_followed"; properties: { source: "profile" | "search" | "public_route" | "feed" } }
	| { name: "profile_unfollowed"; properties: EmptyProps }
	| { name: "route_share_sent"; properties: { has_message: boolean; visibility: RouteVisibility } }
	| { name: "route_share_copied"; properties: EmptyProps }
	| { name: "profile_handle_changed"; properties: EmptyProps }

	// Free-Plan limits (ADR 0039): a signed-in free User ran into a cap Pro
	// lifts. The admin metrics count these per day and match them to Payments.
	| { name: "saved_route_limit_hit"; properties: { limit: number } }
	| { name: "generation_quota_hit"; properties: { limit: number } }

	// Payment: the Pro year pass (ADR 0039)
	| { name: "payment_started"; properties: PaymentProps & { is_extension: boolean } }
	| { name: "payment_completed"; properties: PaymentProps }
	| { name: "payment_cancelled"; properties: PaymentProps };

// The one thing for sale: a one-off Pro year pass (no subscription, so no
// billing interval).
type PaymentProps = { plan: "pro"; offer: "pro_year_pass" };

export type ProductEventName = ProductEvent["name"];
