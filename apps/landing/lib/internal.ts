import { INTERNAL_REQUEST_HEADER } from "@routess/core";

// Server-side only: the deployment's internal key (INTERNAL_KEY, from the API's
// secret) lets the landing's page renders skip the API's per-IP throttle. All
// renders share one address, so without it a crawler burst made the API answer
// 429 and the public pages 500. Unset (dev, previews): no header.
export function internalHeaders(): Record<string, string> {
	const key = process.env.INTERNAL_KEY;
	return key ? { [INTERNAL_REQUEST_HEADER]: key } : {};
}
