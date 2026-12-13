import type { EntityRepository } from "@mikro-orm/core";
import { InjectRepository } from "@mikro-orm/nestjs";
import { Injectable, NotFoundException } from "@nestjs/common";

import { Follow } from "../entities/follow.entity";
import { User } from "../entities/user.entity";
import { RouteLibraryService } from "../route-library/route-library.service";
import { toProfileRouteDto } from "../routes/route.mapper";
import type { ProfileResponseDto } from "./dto/profile-response.dto";

// A Profile is Indexable when it has at least this many Indexable Routes
// (CONTEXT.md "Indexable"; thin-content rule).
export const PROFILE_INDEXABLE_MIN_ROUTES = 3;

@Injectable()
export class ProfilesService {
	constructor(
		@InjectRepository(User)
		private readonly userRepository: EntityRepository<User>,
		@InjectRepository(Follow)
		private readonly followRepository: EntityRepository<Follow>,
		private readonly routeLibrary: RouteLibraryService,
	) {}

	async findByHandle(handle: string, viewerId: number | null): Promise<ProfileResponseDto> {
		const user = await this.userRepository.findOne({ handle });
		if (!user) {
			throw new NotFoundException(`Profile @${handle} not found`);
		}

		const publicRoutes = await this.routeLibrary.publicByOwner(user.id, "profile");
		// Stats over public Routes only (CONTEXT.md "Profile"): aggregated in
		// SQL so they stay correct beyond the listing window.
		const [stats, followers, following] = await Promise.all([
			this.routeLibrary.ownerStats(user.id, "public"),
			this.followRepository.count({ followee: user.id }),
			this.followRepository.count({ follower: user.id }),
		]);
		// null for anonymous viewers and for the owner (no self-follow).
		const isFollowing =
			viewerId === null || viewerId === user.id
				? null
				: (await this.followRepository.count({ follower: viewerId, followee: user.id })) > 0;

		// Indexable Profile gate (CONTEXT.md): >= 3 Indexable Routes, counted
		// the same way as the sitemap gate (findIndexable).
		const indexableCount = await this.routeLibrary.indexableCountFor(user.id);

		return {
			handle: user.handle,
			name: user.name,
			avatar: user.avatar ?? null,
			stats: {
				publicRoutes: stats.count,
				totalDistance: Math.round(stats.distance),
				totalElevationGain: Math.round(stats.elevationGain),
				followers,
				following,
			},
			isFollowing,
			isIndexable: indexableCount >= PROFILE_INDEXABLE_MIN_ROUTES,
			routes: publicRoutes.map((r) => toProfileRouteDto(r)),
		};
	}

	// Indexable Profiles for the landing sitemap: owners with enough Indexable
	// Routes, dated by their most recently changed one.
	async findIndexable(): Promise<Array<{ handle: string; updatedAt: string }>> {
		const byOwner = await this.routeLibrary.indexableOwners();
		const ownerIds = [...byOwner.entries()]
			.filter(([, v]) => v.count >= PROFILE_INDEXABLE_MIN_ROUTES)
			.map(([id]) => id);
		if (ownerIds.length === 0) return [];
		const users = await this.userRepository.find({ id: { $in: ownerIds } }, { fields: ["id", "handle"] });
		return users.map((u) => {
			const entry = byOwner.get(u.id);
			const updatedAt = entry?.updatedAt instanceof Date ? entry.updatedAt.toISOString() : new Date().toISOString();
			return { handle: u.handle, updatedAt };
		});
	}
}
