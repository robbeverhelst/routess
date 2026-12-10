import { createHash, timingSafeEqual } from "node:crypto";

import { type ExecutionContext, Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
import { INTERNAL_REQUEST_HEADER } from "@routess/core";

import { PAT_TOKEN_PREFIX } from "../personal-access-tokens.service";

// Drop-in ThrottlerGuard replacement that isolates PAT-authenticated
// requests into their own per-token bucket. The default tracker is IP
// per request; on a request carrying `Authorization: Bearer routess_pat_…`
// we instead bucket by a short SHA-256 fingerprint of the bearer value,
// so a runaway agent loop throttles itself without locking the owning
// user's cookie session out of the same IP. ADR-0022.
//
// The throttler global guard runs before auth strategies populate
// req.user, which is why we sniff the Authorization header here rather
// than read req.user.jti. The fingerprint is one-way (no plaintext in
// metrics / log lines) and stable per token.
@Injectable()
export class AuthAwareThrottlerGuard extends ThrottlerGuard {
	// The landing's server-side renders all come from one address, so a crawler
	// burst used up that address's bucket and the public pages answered 500.
	// Requests carrying the deployment's INTERNAL_KEY (INTERNAL_REQUEST_HEADER) skip it.
	protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
		const req = context.switchToHttp().getRequest<{ headers?: Record<string, unknown> }>();
		if (isInternalRequest(req?.headers?.[INTERNAL_REQUEST_HEADER], process.env.INTERNAL_KEY)) return true;
		return super.shouldSkip(context);
	}

	protected override getTracker(req: Record<string, unknown>): Promise<string> {
		const headers = req.headers as Record<string, unknown> | undefined;
		const authHeader = headers?.authorization;
		if (typeof authHeader === "string") {
			const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
			if (bearer.startsWith(PAT_TOKEN_PREFIX)) {
				const fingerprint = createHash("sha256").update(bearer).digest("hex").slice(0, 16);
				return Promise.resolve(`pat:${fingerprint}`);
			}
		}
		return super.getTracker(req);
	}
}

/** True when the header matches the configured internal key; never with no key set. */
export function isInternalRequest(header: unknown, key: string | undefined): boolean {
	if (!key || typeof header !== "string") return false;
	const a = Buffer.from(header);
	const b = Buffer.from(key);
	return a.length === b.length && timingSafeEqual(a, b);
}
