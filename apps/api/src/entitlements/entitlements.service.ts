import { EntityManager } from "@mikro-orm/postgresql";
import { Inject, Injectable } from "@nestjs/common";
import { FREE_SAVED_ROUTE_LIMIT, type ProGatedFeature } from "@routess/core";

import type { AppConfig, GenerationQuotaTier } from "../config/app-config";
import { APP_CONFIG } from "../config/config.module";
import { Entitlement, type EntitlementSource } from "../entities/entitlement.entity";
import type { UserPlan } from "../entities/user.entity";
import { RouteLibraryService } from "../route-library/route-library.service";
import { type Feature, FEATURES, type PlanFeatureMatrix } from "./features";
import { extendExpiry, type GrantLength } from "./grant-length";
import { type PlanStatus, PRO_GRANTS_SQL, type ProGrantsRow, resolvePlanStatus } from "./plan-status";
import { ProRequiredException, SavedRouteLimitException } from "./pro-gate.exception";

export const PLAN_FEATURE_MATRIX = Symbol("PLAN_FEATURE_MATRIX");

// Anonymous callers pass null and are treated as the free Plan with no grants.
// The stored Plan is read from the database, so any object with the User id
// will do.
export type EntitlementSubject = { id: number } | null;

// The API's single answer to "may this User use this Feature?" and "which
// Plan is this User on right now?" (#135, ADR 0039).
@Injectable()
export class EntitlementsService {
	constructor(
		private readonly em: EntityManager,
		@Inject(APP_CONFIG) private readonly config: AppConfig,
		@Inject(PLAN_FEATURE_MATRIX) private readonly planFeatures: PlanFeatureMatrix,
		private readonly routeLibrary: RouteLibraryService,
	) {}

	async can(user: EntitlementSubject, feature: Feature, now = new Date()): Promise<boolean> {
		// Billing off is the self-host story: everything is unlocked, so a
		// self-hosted instance never meets a paywall.
		if (!this.config.billing.enabled) return true;
		const plan = user ? (await this.planStatus(user, now)).plan : "free";
		if (this.planFeatures[plan].includes(feature)) return true;
		if (!user) return false;

		const grants = await this.em.count(Entitlement, {
			user: user.id,
			feature,
			$or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
		});
		return grants > 0;
	}

	// can(), as a gate: throws the typed 403 the web and the CLI recognise.
	async assertCan(
		user: EntitlementSubject,
		feature: Exclude<ProGatedFeature, "unlimited_saved_routes">,
		now = new Date(),
	): Promise<void> {
		if (!(await this.can(user, feature, now))) throw new ProRequiredException(feature);
	}

	// Every Feature can() would allow the User now, in one plan read and one
	// grant read, for the web to draw its Pro states from.
	async unlockedFeatures(user: NonNullable<EntitlementSubject>, now = new Date()): Promise<Feature[]> {
		if (!this.config.billing.enabled) return [...FEATURES];
		const { plan } = await this.planStatus(user, now);
		const grants = await this.em.find(
			Entitlement,
			{ user: user.id, feature: { $ne: null }, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
			{ fields: ["feature"] },
		);
		const granted = new Set(grants.map((grant) => grant.feature));
		return FEATURES.filter((feature) => this.planFeatures[plan].includes(feature) || granted.has(feature));
	}

	// How many Routes the User has saved and how many they may save; a null
	// limit means unlimited (Pro, or billing off).
	async savedRouteAllowance(
		user: NonNullable<EntitlementSubject>,
		unlimited: boolean,
	): Promise<{ count: number; limit: number | null }> {
		const count = await this.routeLibrary.count(user.id);
		return { count, limit: unlimited ? null : FREE_SAVED_ROUTE_LIMIT };
	}

	// Gate for anything that creates a saved Route: runs `save` unless a free
	// User is at the cap. A free User past the cap keeps every Route; only a
	// new one is refused. The count and the insert share one transaction
	// holding the User row lock, so two concurrent saves cannot both pass.
	async saveWithinRouteAllowance<T>(
		user: NonNullable<EntitlementSubject>,
		save: (em: EntityManager) => Promise<T>,
	): Promise<T> {
		if (await this.can(user, "unlimited_saved_routes")) return save(this.em);
		return this.em.transactional(async (em) => {
			await em.execute(`select "id" from "user" where "id" = ? for update`, [user.id]);
			const count = await this.routeLibrary.count(user.id, em);
			if (count >= FREE_SAVED_ROUTE_LIMIT) throw new SavedRouteLimitException(FREE_SAVED_ROUTE_LIMIT);
			return save(em);
		});
	}

	async planStatus(user: NonNullable<EntitlementSubject>, now = new Date()): Promise<PlanStatus> {
		const [row] = await this.em.execute<ProGrantsRow[]>(
			`select u."plan" as "stored_plan", pro."latest", pro."open_ended", pro."count"
			from "user" u
			${PRO_GRANTS_SQL}
			where u."id" = ?`,
			[now, user.id],
		);
		return resolvePlanStatus(row);
	}

	// Which generation quota applies (ADR 0039): anonymous, or the Plan in effect.
	async quotaTier(user: EntitlementSubject, now = new Date()): Promise<GenerationQuotaTier> {
		if (!user) return "anonymous";
		return (await this.planStatus(user, now)).plan;
	}

	// Sets the User's Plan grant from `source` to end at `expiresAt` (null:
	// never), replacing that source's row and reviving a revoked one. Same
	// locking rule as extendPlanGrant.
	async setPlanGrant(
		em: EntityManager,
		grant: { userId: number; plan: UserPlan; source: EntitlementSource; expiresAt: Date | null },
	): Promise<void> {
		await em.execute(
			`insert into "entitlement" ("user_id", "plan", "source", "expires_at", "created_at", "updated_at")
			values (?, ?, ?, ?, now(), now())
			on conflict ("user_id", "plan", "source")
			do update set "expires_at" = excluded."expires_at", "deleted_at" = null, "updated_at" = now()`,
			[grant.userId, grant.plan, grant.source, grant.expiresAt],
		);
	}

	// Starts or extends the User's Plan grant from `source` and returns its new
	// expiry. The length counts from `from` or from the end of the time the
	// User already holds on that Plan (any source), whichever is later. Run it
	// inside a transaction that holds the User row lock (`select ... for
	// update`), so two concurrent grants cannot both extend from the same end.
	async extendPlanGrant(
		em: EntityManager,
		grant: { userId: number; plan: UserPlan; source: EntitlementSource; from: Date; length: GrantLength },
	): Promise<Date> {
		const [current] = await em.execute<{ latest: Date | null }[]>(
			`select max("expires_at") as "latest" from "entitlement"
			where "user_id" = ? and "plan" = ? and "deleted_at" is null`,
			[grant.userId, grant.plan],
		);
		const expiresAt = extendExpiry(current?.latest ? new Date(current.latest) : null, grant.from, grant.length);
		await this.setPlanGrant(em, { userId: grant.userId, plan: grant.plan, source: grant.source, expiresAt });
		return expiresAt;
	}
}
