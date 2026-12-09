import { EntityManager, EntityRepository, wrap } from "@mikro-orm/core";
import { InjectRepository } from "@mikro-orm/nestjs";
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";

import type { AppConfig } from "../config/app-config";
import { APP_CONFIG } from "../config/config.module";
import { CollectionRoute } from "../entities/collection-route.entity";
import { Collection } from "../entities/collection.entity";
import { Route } from "../entities/route.entity";
import type { User } from "../entities/user.entity";
import { EntitlementsService } from "../entitlements/entitlements.service";
import { asViewer, mayReadRoute, type Viewer, visibilityRule } from "../routes/route-access";
import { toRouteResponseDto } from "../routes/route.mapper";
import { toPublicUserDto } from "../users/user.mapper";
import type { CollectionDetailResponseDto, CollectionResponseDto } from "./dto/collection-response.dto";
import type { CreateCollectionDto } from "./dto/create-collection.dto";
import type { SetCollectionRoutesDto } from "./dto/set-collection-routes.dto";
import type { UpdateCollectionDto } from "./dto/update-collection.dto";

@Injectable()
export class CollectionsService {
	constructor(
		@InjectRepository(Collection)
		private readonly collectionRepository: EntityRepository<Collection>,
		@InjectRepository(Route)
		private readonly routeRepository: EntityRepository<Route>,
		private readonly em: EntityManager,
		@Inject(APP_CONFIG)
		private readonly config: AppConfig,
		private readonly entitlements: EntitlementsService,
	) {}

	// Pivot rows ordered by position. A Collection the viewer may read acts as
	// a link to its members, so a member is shown when the viewer could read
	// it by id (the owner: all of them) or by link (anyone: all but private).
	// Non-owners never see private routes, even inside a public collection.
	// A soft-deleted member is dropped
	// explicitly (ADR 0012): whether relation populate honours the filter is
	// the ORM's call, so a member it leaves as an unloaded reference or loads
	// with deletedAt set never reaches a response.
	private visibleRoutes(collection: Collection, viewer: Viewer): Route[] {
		return collection.routes
			.getItems()
			.sort((a, b) => a.position - b.position)
			.map((cr) => cr.route)
			.filter((r) => wrap(r).isInitialized() && !r.deletedAt)
			.filter((r) => mayReadRoute(r, viewer, "id") || mayReadRoute(r, viewer, "token"));
	}

	private toResponseDto(collection: Collection, viewer: Viewer): CollectionResponseDto {
		const routes = this.visibleRoutes(collection, viewer);
		const owner = wrap(collection.user).toJSON() as User;
		return {
			id: collection.id,
			name: collection.name,
			description: collection.description,
			visibility: collection.visibility,
			routeIds: routes.map((r) => r.id),
			routeCount: routes.length,
			shareToken: collection.shareToken,
			user: toPublicUserDto(owner, this.config.analytics.salt),
			createdAt: collection.createdAt.toISOString(),
			updatedAt: collection.updatedAt.toISOString(),
		};
	}

	private toDetailResponseDto(collection: Collection, viewerId: number | null): CollectionDetailResponseDto {
		const viewer = asViewer(viewerId);
		const routes = this.visibleRoutes(collection, viewer);
		return {
			...this.toResponseDto(collection, viewer),
			// A Collection holds only its owner's Routes. A stranger gets the
			// stranger shape: an unlisted member is readable through the
			// Collection, but its own share token is not handed out (ADR 0027).
			routes: routes.map((r) => toRouteResponseDto(r, viewer, this.config.analytics.salt)),
		};
	}

	async findAll(userId: number): Promise<CollectionResponseDto[]> {
		const collections = await this.collectionRepository.find(
			{ user: userId },
			{ populate: ["user", "routes", "routes.route"], orderBy: { createdAt: "DESC" } },
		);
		return collections.map((c) => this.toResponseDto(c, { id: userId }));
	}

	// Collections are Pro (ADR 0039): a free User keeps reading, renaming and
	// deleting the ones they have and may take Routes out, but not create one
	// or add a Route.
	async create(dto: CreateCollectionDto, userId: number): Promise<CollectionResponseDto> {
		await this.entitlements.assertCan({ id: userId }, "collections");
		const collection = this.collectionRepository.create({
			name: dto.name,
			description: dto.description,
			visibility: dto.visibility ?? "private",
			user: userId,
		});
		await this.em.persist(collection).flush();
		await this.em.populate(collection, ["user"]);
		return this.toResponseDto(collection, { id: userId });
	}

	// Same visibility semantics as routes: ids serve owners and public
	// collections only (unlisted would be enumerable via sequential ids);
	// unlisted access goes through findOneByShareToken. 404, never 403, to
	// avoid leaking existence.
	async findOne(id: number, viewerId: number | null): Promise<CollectionDetailResponseDto> {
		const collection = await this.collectionRepository.findOne(
			{ id },
			{ populate: ["user", "routes", "routes.route", "routes.route.user"] },
		);
		if (!collection) {
			throw new NotFoundException(`Collection with ID ${id} not found`);
		}
		if (!visibilityRule(collection.user.id, asViewer(viewerId), collection.visibility, "id")) {
			throw new NotFoundException(`Collection with ID ${id} not found`);
		}
		return this.toDetailResponseDto(collection, viewerId);
	}

	// Share-link lookup: serves public and unlisted collections to anyone
	// holding the unguessable token; private 404s even with the token.
	async findOneByShareToken(shareToken: string, viewerId: number | null): Promise<CollectionDetailResponseDto> {
		const collection = await this.collectionRepository.findOne(
			{ shareToken },
			{ populate: ["user", "routes", "routes.route", "routes.route.user"] },
		);
		if (!collection || !visibilityRule(collection.user.id, asViewer(viewerId), collection.visibility, "token")) {
			throw new NotFoundException("Collection not found");
		}
		return this.toDetailResponseDto(collection, viewerId);
	}

	async update(id: number, dto: UpdateCollectionDto, userId: number): Promise<CollectionResponseDto> {
		const collection = await this.findOwnedOrFail(id, userId);
		this.collectionRepository.assign(collection, dto);
		await this.em.persist(collection).flush();
		return this.toResponseDto(collection, { id: userId });
	}

	async remove(id: number, userId: number): Promise<void> {
		const collection = await this.findOwnedOrFail(id, userId);
		collection.deletedAt = new Date();
		await this.em.persist(collection).flush();
	}

	// Replaces the full membership; the array order defines positions. All
	// referenced routes must exist and belong to the caller.
	async setRoutes(id: number, dto: SetCollectionRoutesDto, userId: number): Promise<CollectionDetailResponseDto> {
		const uniqueIds = new Set(dto.routeIds);
		if (uniqueIds.size !== dto.routeIds.length) {
			throw new BadRequestException("routeIds must not contain duplicates");
		}
		const collection = await this.findOwnedOrFail(id, userId);
		const owned = await this.routeRepository.find({ id: { $in: dto.routeIds }, user: userId });
		if (owned.length !== uniqueIds.size) {
			throw new BadRequestException("routeIds must reference your own routes");
		}
		// Diff in place rather than remove-all + re-add: recreating a pivot row
		// for a kept route would insert before the orphan delete flushes and
		// trip the (collection, route) unique constraint.
		const existingByRouteId = new Map(collection.routes.getItems().map((cr) => [cr.route.id, cr]));
		if (dto.routeIds.some((routeId) => !existingByRouteId.has(routeId))) {
			await this.entitlements.assertCan({ id: userId }, "collections");
		}
		const keep = new Set(dto.routeIds);
		for (const cr of collection.routes.getItems()) {
			if (!keep.has(cr.route.id)) collection.routes.remove(cr);
		}
		dto.routeIds.forEach((routeId, index) => {
			const existing = existingByRouteId.get(routeId);
			if (existing) {
				existing.position = index;
			} else {
				collection.routes.add(this.em.create(CollectionRoute, { collection, route: routeId, position: index }));
			}
		});
		await this.em.persist(collection).flush();
		await this.em.populate(collection, ["routes.route.user"]);
		return this.toDetailResponseDto(collection, userId);
	}

	private async findOwnedOrFail(id: number, userId: number): Promise<Collection> {
		const collection = await this.collectionRepository.findOne(
			{ id, user: userId },
			{ populate: ["user", "routes", "routes.route"] },
		);
		if (!collection) {
			throw new NotFoundException(`Collection with ID ${id} not found`);
		}
		return collection;
	}
}
