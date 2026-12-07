import { MikroOrmModule } from "@mikro-orm/nestjs";
import { Module } from "@nestjs/common";

import { Route } from "../entities/route.entity";
import { User } from "../entities/user.entity";
import { EntitlementsModule } from "../entitlements/entitlements.module";
import { ExternalRoutesModule } from "../external-routes/external-routes.module";
import { PlacesModule } from "../places/places.module";
import { RouteLibraryModule } from "../route-library/route-library.module";
import { RoutingModule } from "../routing/routing.module";
import { RouteAccess } from "./route-access";
import { RouteWriter } from "./route-writer";
import { RoutesController } from "./routes.controller";
import { RoutesService } from "./routes.service";
import { SurfaceCompositionService } from "./surface-composition.service";

@Module({
	imports: [
		MikroOrmModule.forFeature([Route, User]),
		PlacesModule,
		RoutingModule,
		ExternalRoutesModule,
		EntitlementsModule,
		RouteLibraryModule,
	],
	controllers: [RoutesController],
	providers: [RoutesService, RouteWriter, RouteAccess, SurfaceCompositionService],
	exports: [RoutesService, RouteWriter, RouteAccess],
})
export class RoutesModule {}
