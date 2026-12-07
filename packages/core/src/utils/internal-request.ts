// The header the landing's server-side renders send with the deployment's
// INTERNAL_KEY so the API's per-IP throttle skips them (#504). Declared once so
// the sender (apps/landing) and the reader (the API's AuthAwareThrottlerGuard)
// cannot drift apart. The two roll out separately, so the value is wire
// protocol: changing it breaks the bypass until both sides have shipped.
export const INTERNAL_REQUEST_HEADER = "x-routess-internal";
