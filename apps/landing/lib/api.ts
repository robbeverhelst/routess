import { INTERNAL_REQUEST_HEADER } from "@routess/core";

// The landing's one door to the API. Server-side only: it sends the
// deployment's internal key and relies on Next's fetch cache.
// Callers say how fresh the answer must be and what a 404 means; this module
// owns the base URL, the internal header, the revalidate tier and the error
// policy, so a page or sitemap never builds a fetch by hand.

// Server-side base (in-cluster service URL via Helm).
const API_URL = process.env.API_URL ?? "https://api.routess.com";
// Browser-facing API host for hrefs rendered into HTML (GPX downloads).
export const PUBLIC_API_URL = process.env.PUBLIC_API_URL ?? "https://api.routess.com";

// Next ISR revalidate window per kind of data, in seconds (ADR 0032).
// - visibility: visibility-governed pages (public Route, Profile). Must stay
//   within the VisibilityPropagation bound (CONTEXT.md, at most 60s): a Route
//   flipped back to private drops off the page within it.
// - hub: RegionalHub lists and their Route lists.
// - seed: ExternalRoutes, immutable between weekly seed refreshes (ADR 0035).
// - sitemap: sitemap feeds; each page is cached so a crawl costs the API one
//   pass per hour per replica rather than one per request.
export const REVALIDATE_SECONDS = {
	visibility: 60,
	hub: 300,
	seed: 3600,
	sitemap: 3600,
} as const satisfies Record<string, number>;

export type Freshness = keyof typeof REVALIDATE_SECONDS;

export interface ApiGetOptions {
	freshness: Freshness;
	// Names the call in the error: `${label} failed with ${status}`.
	label: string;
	// What a 404 means. "null": the thing does not exist (the page answers
	// notFound()). "throw" (default): any non-2xx is a failure.
	onMissing?: "null" | "throw";
	// Legacy policy kept from before this module: any non-2xx (404 and 5xx
	// alike) answers this value instead of throwing. Network errors still throw.
	orElse?: unknown;
}

/**
 * GET an API path (`/api/v1/...`) and parse the JSON body. Non-2xx throws, except a 404 with
 * `onMissing: "null"`, or any non-2xx when `orElse` is given.
 */
export async function apiGet<T>(
	path: string,
	options: ApiGetOptions & { onMissing: "null"; orElse?: never },
): Promise<T | null>;
export async function apiGet<T>(path: string, options: ApiGetOptions & { onMissing?: never; orElse: T }): Promise<T>;
export async function apiGet<T>(
	path: string,
	options: ApiGetOptions & { onMissing?: "throw"; orElse?: never },
): Promise<T>;
export async function apiGet<T>(path: string, options: ApiGetOptions): Promise<T | null> {
	const res = await request(path, options.freshness);
	if (!res.ok && "orElse" in options) return options.orElse as T;
	if (res.status === 404 && options.onMissing === "null") return null;
	if (!res.ok) throw new Error(`${options.label} failed with ${res.status}`);
	return (await res.json()) as T;
}

/** Like `apiGet` (non-2xx always throws), plus the X-Total-Count header for paged lists; `total` is null when absent. */
export async function apiGetPage<T>(
	path: string,
	options: Omit<ApiGetOptions, "onMissing" | "orElse">,
): Promise<{ items: T; total: number | null }> {
	const res = await request(path, options.freshness);
	if (!res.ok) throw new Error(`${options.label} failed with ${res.status}`);
	const items = (await res.json()) as T;
	const header = res.headers.get("x-total-count");
	return { items, total: header === null ? null : Number(header) };
}

function request(path: string, freshness: Freshness): Promise<Response> {
	return fetch(`${API_URL}${path}`, {
		headers: internalHeaders(),
		next: { revalidate: REVALIDATE_SECONDS[freshness] },
	});
}

// The deployment's internal key (INTERNAL_KEY, from the API's secret) lets the
// landing's page renders skip the API's per-IP throttle. All renders share one
// address, so without it a crawler burst made the API answer 429 and the
// public pages 500. Unset (dev, previews): no header.
export function internalHeaders(): Record<string, string> {
	const key = process.env.INTERNAL_KEY;
	return key ? { [INTERNAL_REQUEST_HEADER]: key } : {};
}
