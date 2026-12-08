import { EntityRepository } from "@mikro-orm/core";
import { InjectRepository } from "@mikro-orm/nestjs";
import { Injectable, NotFoundException } from "@nestjs/common";

import { Route, type RouteVisibility } from "../entities/route.entity";

// Who may read a Route (ADR 0027). This Module is the only place the
// RouteVisibility read rules are evaluated; every read path asks it instead
// of re-deriving owner-or-public by hand. Read side only: invariants on write
// stay with RouteWriter (ADR 0011).
//
// Invariants callers can rely on:
// - A refusal is a 404, never a 403: existence must not leak.
// - By id: the owner always; anyone else only a `public` Route. Unlisted is
//   never served by id to a non-owner, since ids are sequential and
//   enumerable and would defeat "only people with the link".
// - By share token: anything but `private`. Flipping a Route to private
//   revokes every link to it.

export type Viewer = { id: number } | null;
export type RouteRef = { id: number } | { shareToken: string };

// Controllers carry the viewer as a nullable user id.
export function asViewer(userId: number | null): Viewer {
	return userId === null ? null : { id: userId };
}

export interface RouteReadSubject {
	visibility: RouteVisibility;
	user: { id: number };
}

// The rule itself, pure, so tests and the Collection tier can share it.
export function mayReadRoute(route: RouteReadSubject, viewer: Viewer, by: "id" | "token"): boolean {
	if (by === "token") return route.visibility !== "private";
	const isOwner = viewer !== null && route.user.id === viewer.id;
	return isOwner || route.visibility === "public";
}

export interface RouteReadOptions {
	// Load the owner too (the response DTO embeds it). GPX export skips it.
	populateUser?: boolean;
}

@Injectable()
export class RouteAccess {
	constructor(
		@InjectRepository(Route)
		private readonly routeRepository: EntityRepository<Route>,
	) {}

	// The Route `ref` names, when `viewer` may read it; otherwise NotFound.
	async readable(viewer: Viewer, ref: RouteRef, opts: RouteReadOptions = {}): Promise<Route> {
		const populate = opts.populateUser === false ? [] : (["user"] as const);
		if ("shareToken" in ref) {
			const route = await this.routeRepository.findOne({ shareToken: ref.shareToken }, { populate });
			if (!route || !mayReadRoute(route, viewer, "token")) {
				throw new NotFoundException("Route not found");
			}
			return route;
		}
		const route = await this.routeRepository.findOne({ id: ref.id }, { populate });
		if (!route || !mayReadRoute(route, viewer, "id")) {
			throw new NotFoundException(`Route with ID ${ref.id} not found`);
		}
		return route;
	}

	// The owner's view of their own Route, or NotFound (a stranger's Route
	// looks exactly like a missing one).
	async owned(viewer: { id: number }, id: number): Promise<Route> {
		const route = await this.routeRepository.findOne({ id, user: viewer.id }, { populate: ["user"] });
		if (!route) {
			throw new NotFoundException(`Route with ID ${id} not found`);
		}
		return route;
	}
}
