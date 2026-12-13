import { Module } from "@nestjs/common";

import { ConfigModule } from "../config/config.module";
import { RouteLibraryModule } from "../route-library/route-library.module";
import { EntitlementsService, PLAN_FEATURE_MATRIX } from "./entitlements.service";
import { PLAN_FEATURES } from "./features";

@Module({
	imports: [ConfigModule, RouteLibraryModule],
	providers: [EntitlementsService, { provide: PLAN_FEATURE_MATRIX, useValue: PLAN_FEATURES }],
	exports: [EntitlementsService],
})
export class EntitlementsModule {}
