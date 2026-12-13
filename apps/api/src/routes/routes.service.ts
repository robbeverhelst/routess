import {
	EntityManager,
	EntityRepository,
	type FilterQuery,
	QueryOrder,
	UniqueConstraintViolationException,
} from "@mikro-orm/core";
import { InjectRepository } from "@mikro-orm/nestjs";
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { isRouteIndexable, pathIntersectsBbox } from "@routess/core";

import type { AppConfig } from "../config/app-config";
import { APP_CONFIG } from "../config/config.module";
import { Route } from "../entities/route.entity";
import { ExternalRoutesService } from "../external-routes/external-routes.service";
import { PlacesService } from "../places/places.service";
import { RouteLibraryService } from "../route-library/route-library.service";
import { ROUTE_DELETED, type RouteDeletedEvent } from "../telemetry/domain-events";
import type { CreateRouteDto } from "./dto/create-route.dto";
import type { PublicRouteSummaryDto } from "./dto/public-route-summary.dto";
import {
	parseBbox,
	type PublicListingFilters,
	publicListingWhere,
	type PublicRoutesQueryDto,
} from "./dto/public-routes-query.dto";
import type { RouteResponseDto } from "./dto/route-response.dto";
import type { UpdateRouteDto } from "./dto/update-route.dto";
import { asViewer, RouteAccess, type Viewer, visibleTo } from "./route-access";
import { applyBbox, type RouteOrigin, RouteWriter, stampPublishedAt } from "./route-writer";
import { type RouteResponseOptions, toPublicRouteSummaryDto, toRouteResponseDto } from "./route.mapper";
import { SurfaceCompositionService } from "./surface-composition.service";

// Exactly what PublicRouteSummaryDto and the Indexable gate read. Loading the
// whole entity here pulls the `geometry` and `waypoints` JSONB blobs for every
// candidate row, which is the difference between a few MB and ~700MB per
// request on a corpus this size (#354). The Discover gate adds `geometry`
// because it renders map previews; neither surface ever needs `waypoints`.
const INDEXABLE_SUMMARY_FIELDS = [
	"id",
	"name",
	"description",
	"visibility",
	"distance",
	"activity",
	"elevationGain",
	"tags",
	"publishedAt",
	"placeCity",
	"placeRegion",
	"placeCountryCode",
	"updatedAt",
	"user.id",
	"user.name",
	"user.handle",
	"user.avatar",
] as const;

const DISCOVER_SUMMARY_FIELDS = [...INDEXABLE_SUMMARY_FIELDS, "geometry"] as const;

@Injectable()
export class RoutesService {
	constructor(
		@InjectRepository(Route)
		private readonly routeRepository: EntityRepository<Route>,
		private readonly em: EntityManager,
		private readonly events: EventEmitter2,
		@Inject(APP_CONFIG)
		private readonly config: AppConfig,
		private readonly places: PlacesService,
		private readonly surfaces: SurfaceCompositionService,
		private readonly externalRoutes: ExternalRoutesService,
		private readonly writer: RouteWriter,
		private readonly access: RouteAccess,
		private readonly routeLibrary: RouteLibraryService,
	) {}

	private toResponseDto(route: Route, viewer: Viewer, options?: RouteResponseOptions): RouteResponseDto {
		return toRouteResponseDto(route, viewer, this.config.analytics.salt, options);
	}

	// The User's Route carrying this clientRef, if any (see Route.clientRef).
	private async findByClientRef(userId: number, clientRef: string): Promise<RouteResponseDto | null> {
		const existing = await this.em.findOne(Route, { user: userId, clientRef }, { populate: ["user"] });
		return existing ? this.toResponseDto(existing, { id: userId }) : null;
	}

	async create(createRouteDto: CreateRouteDto, userId: number): Promise<RouteResponseDto> {
		const { clientRef } = createRouteDto;
		// A replayed create (same clientRef) returns the Route it made the first
		// time, before the cap check, so claiming a device's routes twice never
		// duplicates them nor counts them against the cap again.
		if (clientRef) {
			const existing = await this.findByClientRef(userId, clientRef);
			if (existing) return existing;
		}
		try {
			return await this.createNew(createRouteDto, userId);
		} catch (error) {
			// Two concurrent replays: the unique (user, clientRef) constraint
			// lets one insert win, and the loser returns the winner's Route.
			if (clientRef && error instanceof UniqueConstraintViolationException) {
				this.em.clear();
				const existing = await this.findByClientRef(userId, clientRef);
				if (existing) return existing;
			}
			throw error;
		}
	}

	private async createNew(createRouteDto: CreateRouteDto, userId: number): Promise<RouteResponseDto> {
		const { provenance, forkedFromExternalRouteId, ...input } = createRouteDto;
		let origin: RouteOrigin;
		if (forkedFromExternalRouteId != null) {
			origin = { kind: "fork", input, externalRouteId: forkedFromExternalRouteId };
		} else if (provenance === "external-fork") {
			// external-fork promises an inherited license; without its source
			// there is none to carry.
			throw new BadRequestException("Provenance 'external-fork' requires forkedFromExternalRouteId");
		} else {
			origin = { kind: "draft", input, provenance };
		}
		return this.toResponseDto(await this.writer.create(userId, origin), { id: userId });
	}

	async findAll(userId: number, limit: number, offset: number): Promise<{ items: RouteResponseDto[]; total: number }> {
		const [routes, total] = await this.routeRepository.findAndCount(
			{ user: userId },
			{ populate: ["user"], orderBy: { createdAt: "DESC" }, limit, offset },
		);
		return { items: routes.map((route) => this.toResponseDto(route, { id: userId })), total };
	}

	// findOne (by numeric id): owners see their route regardless of visibility;
	// non-owners only see 'public'. Unlisted routes are NOT served by id — ids
	// are sequential and enumerable, which would defeat the "only people with
	// the link" tier; unlisted access goes through findOneByShareToken instead.
	// Everything else 404s (never 403, to avoid leaking existence).
	async findOne(id: number, viewerId: number | null): Promise<RouteResponseDto> {
		const viewer = asViewer(viewerId);
		return this.toResponseDto(await this.access.readable(viewer, { id }), viewer);
	}

	// Share-link lookup: serves public and unlisted routes to anyone holding
	// the unguessable token. Private routes 404 even with the token (revoking
	// a share is as simple as flipping the route back to private).
	async findOneByShareToken(shareToken: string, viewerId: number | null = null): Promise<RouteResponseDto> {
		const viewer = asViewer(viewerId);
		return this.toResponseDto(await this.access.readable(viewer, { shareToken }), viewer, { viaShareToken: true });
	}

	// Public route listing behind two gates (CONTEXT.md "Discover"):
	// - indexable: the SEO surface (landing sitemap, future RegionalHubs).
	//   SQL prefilters the cheap conditions; the canonical gate
	//   (isRouteIndexable in @routess/core) decides, so landing and API can
	//   never disagree. The in-memory window is acceptable while the
	//   indexable corpus is small.
	// - public: the in-app Discover surface. Every public Route qualifies;
	//   ordered by PublishedAt (the domain's discovery ordering), with
	//   downsampled geometry for map previews.
	async findPublicListing(
		query: PublicRoutesQueryDto,
		limit: number,
		offset: number,
	): Promise<{ items: PublicRouteSummaryDto[]; total: number }> {
		const gate = query.gate ?? "indexable";
		const filters: PublicListingFilters = {
			activity: query.activity,
			placeCity: query.placeCity,
			minDistance: query.minDistance,
			maxDistance: query.maxDistance,
			bbox: query.bbox ? parseBbox(query.bbox) : undefined,
		};
		const where = { ...visibleTo(null), ...publicListingWhere(filters, gate) } as FilterQuery<Route>;

		// The seeded ExternalRoute layer is unioned in at read time (the ODbL
		// "Produced Work", ADR 0035). We fetch a window of `offset + limit` from
		// each source, merge, sort, and slice, since the two tables are wholly
		// independent and cannot be joined in SQL. Fine at our volumes.
		const take = offset + limit;

		if (gate === "public") {
			// Fetch beyond the page so the exact path-in-viewport filter below
			// can drop bbox false positives without under-filling the page.
			const window = take * 2;
			const [routes, routeTotal] = await this.routeRepository.findAndCount(where, {
				fields: DISCOVER_SUMMARY_FIELDS,
				populate: ["user"],
				orderBy: { publishedAt: QueryOrder.DESC_NULLS_LAST, id: "DESC" },
				limit: window,
			});
			const routeItems = routes.map((route) =>
				toPublicRouteSummaryDto(route, this.config.analytics.salt, { includeGeometry: true }),
			);
			const external = await this.externalRoutes.findPublicMatches(filters, "public", window);
			// The bbox columns over-match long routes whose box overlaps the
			// viewport while the path runs elsewhere (ADR 0030); Discover renders
			// the result, so apply the exact check on the downsampled geometry.
			const view = filters.bbox;
			const inView = (item: PublicRouteSummaryDto) =>
				!view || !item.geometry || item.geometry.length < 2 || pathIntersectsBbox(item.geometry, view);
			const merged = mergeSummariesDesc(routeItems.filter(inView), external.items.filter(inView), publicSortKey).slice(
				offset,
				offset + limit,
			);
			return { items: merged, total: routeTotal + external.total };
		}

		// publicListingWhere now applies the Indexable gate in SQL, so this is a
		// bounded page rather than the old scan-then-filter-in-memory (#354).
		// isRouteIndexable stays the canonical gate over what comes back: the SQL
		// is deliberately no tighter, so it can only ever reject a straggler.
		const [candidates, routeTotal] = await this.routeRepository.findAndCount(where, {
			fields: INDEXABLE_SUMMARY_FIELDS,
			populate: ["user"],
			orderBy: { updatedAt: "DESC", id: "DESC" },
			limit: take,
		});
		const routeItems = candidates
			.filter((route) => isRouteIndexable(route))
			.map((route) => toPublicRouteSummaryDto(route, this.config.analytics.salt, { includeGeometry: false }));
		const external = await this.externalRoutes.findPublicMatches(filters, "indexable", take);
		const merged = mergeSummariesDesc(routeItems, external.items, indexableSortKey).slice(offset, offset + limit);
		return { items: merged, total: routeTotal + external.total };
	}

	// Public-only listing for someone else's library. Excludes 'private' and
	// 'unlisted' so that "browse Alice's routes" only surfaces Routes she has
	// explicitly marked discoverable.
	async findPublicByOwner(ownerId: number): Promise<RouteResponseDto[]> {
		const routes = await this.routeLibrary.publicByOwner(ownerId, "browse");
		// Publicly cached and identical for every viewer: the stranger shape.
		return routes.map((r) => this.toResponseDto(r, null));
	}

	async update(id: number, updateRouteDto: UpdateRouteDto, userId: number): Promise<RouteResponseDto> {
		const route = await this.access.owned({ id: userId }, id);
		const previousStart = (route.geometry?.[0] ?? route.waypoints[0]?.coord)?.join(",");
		this.routeRepository.assign(route, updateRouteDto);
		stampPublishedAt(route);
		const geometryChanged = updateRouteDto.geometry !== undefined || updateRouteDto.waypoints !== undefined;
		if (geometryChanged) {
			applyBbox(route);
			// Stale composition must never render against new geometry; the
			// async derivation below repopulates it.
			route.surfaceComposition = null;
		}
		await this.em.persist(route).flush();
		await this.em.populate(route, ["user"]);
		const newStart = (route.geometry?.[0] ?? route.waypoints[0]?.coord)?.join(",");
		if (!route.placeCity || newStart !== previousStart) {
			void this.places.derivePlaceForRoute(route.id);
		}
		if (geometryChanged || !route.surfaceComposition) {
			void this.surfaces.deriveForRoute(route.id);
		}
		return this.toResponseDto(route, { id: userId });
	}

	async remove(id: number, userId: number): Promise<void> {
		const route = await this.access.owned({ id: userId }, id);
		route.deletedAt = new Date();
		await this.em.persist(route).flush();
		this.events.emit(ROUTE_DELETED, { userId } satisfies RouteDeletedEvent);
	}

	// Same visibility semantics as findOne: ids serve owners and public routes;
	// unlisted GPX downloads go through the share token.
	async findForGpx(id: number, viewerId: number | null): Promise<Route> {
		return this.access.readable(asViewer(viewerId), { id }, { populateUser: false });
	}

	async findForGpxByShareToken(shareToken: string): Promise<Route> {
		return this.access.readable(null, { shareToken }, { populateUser: false });
	}

	async hardDelete(id: number, userId: number): Promise<void> {
		const route = await this.routeRepository.findOne({ id, user: userId }, { filters: { softDelete: false } });
		if (!route) {
			throw new NotFoundException(`Route with ID ${id} not found`);
		}
		await this.em.remove(route).flush();
	}
}

// Discover orders by PublishedAt; ExternalRoutes have none, so they fall back
// to updatedAt (their import/refresh time). The merge of the two pre-sorted
// windows is stable for the union (ADR 0035).
function publicSortKey(summary: PublicRouteSummaryDto): number {
	const stamp = summary.publishedAt ?? summary.updatedAt;
	return stamp ? Date.parse(stamp) : 0;
}

// The indexable (SEO) surface orders by most-recently-updated for both kinds.
function indexableSortKey(summary: PublicRouteSummaryDto): number {
	return summary.updatedAt ? Date.parse(summary.updatedAt) : 0;
}

// ExternalRoute summaries carry a '{slug}-x{id}' slugId (ADR 0025 amendment).
function isExternalSummary(s: PublicRouteSummaryDto): boolean {
	return /-x\d+$/.test(s.slugId ?? "");
}

// Total order for equal sort keys, so every window of the paged sitemap agrees
// on the order: user Routes before ExternalRoutes, then higher id first.
export function tieBreak(x: PublicRouteSummaryDto, y: PublicRouteSummaryDto): number {
	const kx = isExternalSummary(x) ? 1 : 0;
	const ky = isExternalSummary(y) ? 1 : 0;
	return kx - ky || y.id - x.id;
}

export function mergeSummariesDesc(
	a: PublicRouteSummaryDto[],
	b: PublicRouteSummaryDto[],
	keyFn: (s: PublicRouteSummaryDto) => number,
): PublicRouteSummaryDto[] {
	return [...a, ...b].sort((x, y) => keyFn(y) - keyFn(x) || tieBreak(x, y));
}
