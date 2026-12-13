import { EntityRepository } from "@mikro-orm/core";
import { InjectRepository } from "@mikro-orm/nestjs";
import { EntityManager } from "@mikro-orm/postgresql";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { isValidHandle, mergeUserPreferences } from "@routess/core";

import { AccountLifecycle, SELF_DELETE_GRACE_DAYS } from "../auth/account-lifecycle";
import { User } from "../entities/user.entity";
import type { UpdateCurrentUserDto } from "./dto/update-current-user.dto";
import { isHandleUniqueViolation } from "./handle.util";

@Injectable()
export class UsersService {
	private readonly logger = new Logger(UsersService.name);

	constructor(
		@InjectRepository(User)
		private readonly userRepository: EntityRepository<User>,
		private readonly em: EntityManager,
		private readonly accountLifecycle: AccountLifecycle,
	) {}

	async findOne(id: number): Promise<User> {
		const user = await this.userRepository.findOne({ id });
		if (!user) {
			throw new NotFoundException(`User with ID ${id} not found`);
		}
		return user;
	}

	async update(id: number, updateUserDto: UpdateCurrentUserDto): Promise<User> {
		const user = await this.findOne(id);

		if (updateUserDto.name !== undefined) {
			user.name = updateUserDto.name;
		}
		if (updateUserDto.handle !== undefined && updateUserDto.handle !== user.handle) {
			if (!isValidHandle(updateUserDto.handle)) {
				throw new BadRequestException(
					"Handle must be 3-30 lowercase letters, digits or hyphens, and not a reserved word",
				);
			}
			const taken = await this.userRepository.findOne(
				{ handle: updateUserDto.handle },
				{ filters: { softDelete: false } },
			);
			if (taken) {
				throw new ConflictException("This handle is already taken");
			}
			user.handle = updateUserDto.handle;
		}
		if (updateUserDto.avatar !== undefined) {
			user.avatar = updateUserDto.avatar;
		}
		if (updateUserDto.preferences !== undefined) {
			user.preferences = mergeUserPreferences(user.preferences, updateUserDto.preferences);
		}
		if (updateUserDto.weeklyDigest === false) {
			user.withdrawWeeklyDigest();
		} else if (updateUserDto.weeklyDigest === true && !user.weeklyDigestOptInAt) {
			user.weeklyDigestOptInAt = new Date();
		}

		try {
			await this.em.persist(user).flush();
		} catch (error) {
			// Lost the handle race to a concurrent claim; same 409 as the
			// up-front taken check.
			if (isHandleUniqueViolation(error)) {
				throw new ConflictException("This handle is already taken");
			}
			throw error;
		}
		return user;
	}

	// Self-initiated deletion (ADR 0017); see AccountLifecycle.requestErasure.
	// Distinct from admin-driven soft-delete (ADR 0016), which leaves
	// deletionStatus = 'active' and is reversible by relogin.
	async remove(id: number): Promise<void> {
		await this.accountLifecycle.requestErasure(id);
	}

	// Cancel a pending self-deletion (ADR 0017); see AccountLifecycle.
	async cancelDeletion(id: number): Promise<User> {
		return this.accountLifecycle.cancelErasure(id);
	}

	@Cron(CronExpression.EVERY_DAY_AT_3AM)
	async hardDeleteExpiredAccountsCron(): Promise<void> {
		try {
			const purged = await this.hardDeleteExpiredAccounts();
			if (purged > 0) {
				this.logger.log(`Hard-deleted ${purged} accounts past their ${SELF_DELETE_GRACE_DAYS}-day grace window`);
			}
		} catch (error) {
			this.logger.error("Failed to hard-delete expired accounts", error);
		}
	}

	// Hard-deletes users whose self-initiated deletion grace window has expired.
	// Returns the number of users deleted. Safe to call manually (e.g. in tests).
	async hardDeleteExpiredAccounts(): Promise<number> {
		return this.accountLifecycle.purgeExpiredErasures();
	}
}
