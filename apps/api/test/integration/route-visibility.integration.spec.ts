import { MikroORM } from "@mikro-orm/core";
import type { INestApplication } from "@nestjs/common";
import type { RouteVisibility } from "src/entities/route.entity";
import { Route } from "src/entities/route.entity";
import { User } from "src/entities/user.entity";

import { clearDatabase, closeTestApp, createTestApp, createTestUserWithAuth, withRequestContext } from "../utils";
import request from "../utils/http";

async function createRoute(
	app: INestApplication,
	userId: number,
	visibility: RouteVisibility,
	name = "Route",
): Promise<{ id: number; shareToken: string }> {
	const orm = app.get(MikroORM);
	return withRequestContext(app, async () => {
		const route = orm.em.create(Route, {
			name,
			user: userId,
			waypoints: [
				{ coord: [4.4, 51.2], type: "routed" },
				{ coord: [4.41, 51.21], type: "routed" },
			],
			visibility,
			tags: [],
		});
		await orm.em.persist(route).flush();
		return { id: route.id, shareToken: route.shareToken };
	});
}

describe("Route Visibility Integration Tests", () => {
	let app: INestApplication;

	beforeAll(async () => {
		app = await createTestApp();
	});

	beforeEach(async () => {
		await clearDatabase(app);
	});

	afterAll(async () => {
		await closeTestApp(app);
	});

	describe("GET /routes/:id", () => {
		it("owner can read a private route", async () => {
			const { user, accessToken } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { id } = await createRoute(app, user.id, "private");
			await request(app.getHttpServer())
				.get(`/api/v1/routes/${id}`)
				.set("Authorization", `Bearer ${accessToken}`)
				.expect(200);
		});

		it("anonymous viewer gets 404 (not 403) on a private route", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { id } = await createRoute(app, user.id, "private");
			await request(app.getHttpServer()).get(`/api/v1/routes/${id}`).expect(404);
		});

		it("non-owner authenticated user gets 404 on a private route", async () => {
			const { user: alice } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { accessToken: bobToken } = await createTestUserWithAuth(app, { email: "bob@example.com" });
			const { id } = await createRoute(app, alice.id, "private");
			await request(app.getHttpServer())
				.get(`/api/v1/routes/${id}`)
				.set("Authorization", `Bearer ${bobToken}`)
				.expect(404);
		});

		it("anonymous viewer gets 404 on an unlisted route by numeric id (ids are enumerable)", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { id } = await createRoute(app, user.id, "unlisted");
			await request(app.getHttpServer()).get(`/api/v1/routes/${id}`).expect(404);
		});

		it("anonymous viewer can read an unlisted route via its share token", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { shareToken } = await createRoute(app, user.id, "unlisted");
			const response = await request(app.getHttpServer()).get(`/api/v1/routes/${shareToken}`).expect(200);
			expect(response.body.visibility).toBe("unlisted");
			expect(response.body.shareToken).toBe(shareToken);
		});

		it("share token does not serve a private route (flipping to private revokes the link)", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { shareToken } = await createRoute(app, user.id, "private");
			await request(app.getHttpServer()).get(`/api/v1/routes/${shareToken}`).expect(404);
		});

		// Viewer-aware shape (ADR 0027): only the owner's carries the owner-only
		// fields, so a public Route's link can't outlive a flip to unlisted.
		it("a stranger reading a public route by id gets no shareToken or favourite; the owner gets both", async () => {
			const { user, accessToken } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { accessToken: bobToken } = await createTestUserWithAuth(app, { email: "bob@example.com" });
			const { id, shareToken } = await createRoute(app, user.id, "public");

			const anon = await request(app.getHttpServer()).get(`/api/v1/routes/${id}`).expect(200);
			expect(anon.body.shareToken).toBeUndefined();
			expect(anon.body.favourite).toBeUndefined();

			const stranger = await request(app.getHttpServer())
				.get(`/api/v1/routes/${id}`)
				.set("Authorization", `Bearer ${bobToken}`)
				.expect(200);
			expect(stranger.body.shareToken).toBeUndefined();
			expect(stranger.body.favourite).toBeUndefined();

			const owner = await request(app.getHttpServer())
				.get(`/api/v1/routes/${id}`)
				.set("Authorization", `Bearer ${accessToken}`)
				.expect(200);
			expect(owner.body.shareToken).toBe(shareToken);
			expect(owner.body.favourite).toBe(false);
		});

		it("anonymous viewer can read a public route", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { id } = await createRoute(app, user.id, "public");
			const response = await request(app.getHttpServer()).get(`/api/v1/routes/${id}`).expect(200);
			expect(response.body.visibility).toBe("public");
		});
	});

	// RouteShare goes through the same read rule as GET /routes/:id
	// (RouteAccess): a sender can only share a Route they could read by id.
	describe("POST /social/shares", () => {
		it("404s when a signed-in User shares someone else's unlisted Route by id", async () => {
			const { user: alice } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { accessToken: bobToken } = await createTestUserWithAuth(app, { email: "bob@example.com" });
			const { user: carol } = await createTestUserWithAuth(app, { email: "carol@example.com" });
			const { id } = await createRoute(app, alice.id, "unlisted", "Sunday Gravel");
			const res = await request(app.getHttpServer())
				.post("/api/v1/social/shares")
				.set("Authorization", `Bearer ${bobToken}`)
				.send({ routeId: id, recipientHandle: carol.handle })
				.expect(404);
			// The refusal must not carry the token ref the share would have leaked.
			expect(JSON.stringify(res.body)).not.toContain("sunday-gravel-");
		});

		it("lets the owner share their own unlisted Route; the inbox entry carries the token ref", async () => {
			const { user: alice, accessToken: aliceToken } = await createTestUserWithAuth(app, {
				email: "alice@example.com",
			});
			const { user: bob, accessToken: bobToken } = await createTestUserWithAuth(app, { email: "bob@example.com" });
			const { id, shareToken } = await createRoute(app, alice.id, "unlisted", "Sunday Gravel");
			await request(app.getHttpServer())
				.post("/api/v1/social/shares")
				.set("Authorization", `Bearer ${aliceToken}`)
				.send({ routeId: id, recipientHandle: bob.handle })
				.expect(201);
			const inbox = await request(app.getHttpServer())
				.get("/api/v1/social/shares/inbox")
				.set("Authorization", `Bearer ${bobToken}`)
				.expect(200);
			expect(inbox.body).toHaveLength(1);
			expect(inbox.body[0].route.slugId).toBe(`sunday-gravel-${shareToken}`);
		});

		it("lets a signed-in User share someone else's public Route", async () => {
			const { user: alice } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const { accessToken: bobToken } = await createTestUserWithAuth(app, { email: "bob@example.com" });
			const { user: carol } = await createTestUserWithAuth(app, { email: "carol@example.com" });
			const { id } = await createRoute(app, alice.id, "public", "Sunday Gravel");
			const res = await request(app.getHttpServer())
				.post("/api/v1/social/shares")
				.set("Authorization", `Bearer ${bobToken}`)
				.send({ routeId: id, recipientHandle: carol.handle })
				.expect(201);
			expect(res.body.route.slugId).toBe(`sunday-gravel-${id}`);
		});
	});

	describe("GET /routes/by-user/:userId", () => {
		it("returns only public routes — never private or unlisted", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			await createRoute(app, user.id, "private", "Private route");
			await createRoute(app, user.id, "unlisted", "Unlisted route");
			const { id: publicId } = await createRoute(app, user.id, "public", "Public route");

			const response = await request(app.getHttpServer()).get(`/api/v1/routes/by-user/${user.id}`).expect(200);
			expect(response.body).toHaveLength(1);
			expect(response.body[0].id).toBe(publicId);
			expect(response.body[0].visibility).toBe("public");
		});

		it("lists newest PublishedAt first, id breaking ties, never-published last", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const first = await createRoute(app, user.id, "public", "Created first, published last");
			const second = await createRoute(app, user.id, "public", "Created second, published first");
			const third = await createRoute(app, user.id, "public", "Created third, same PublishedAt as second");
			const unpublished = await createRoute(app, user.id, "public", "Created last, no PublishedAt");
			const sql = app.get(MikroORM).em.getConnection();
			await sql.execute(`update "route" set "published_at" = '2026-12-05T10:00:00Z' where "id" = ?`, [first.id]);
			await sql.execute(`update "route" set "published_at" = '2026-12-01T10:00:00Z' where "id" in (?, ?)`, [
				second.id,
				third.id,
			]);
			await sql.execute(`update "route" set "published_at" = null where "id" = ?`, [unpublished.id]);

			const response = await request(app.getHttpServer()).get(`/api/v1/routes/by-user/${user.id}`).expect(200);
			expect(response.body.map((r: { id: number }) => r.id)).toEqual([first.id, third.id, second.id, unpublished.id]);
		});

		it("returns an empty array when the owner has no public routes", async () => {
			const { user } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			await createRoute(app, user.id, "private");
			await createRoute(app, user.id, "unlisted");
			const response = await request(app.getHttpServer()).get(`/api/v1/routes/by-user/${user.id}`).expect(200);
			expect(response.body).toHaveLength(0);
		});
	});

	describe("POST /routes — default visibility", () => {
		it("falls back to 'private' when the owner has no preference set", async () => {
			const { accessToken } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const response = await request(app.getHttpServer())
				.post("/api/v1/routes")
				.set("Authorization", `Bearer ${accessToken}`)
				.send({
					name: "Default-visibility route",
					waypoints: [
						{ coord: [4.4, 51.2], type: "routed" },
						{ coord: [4.41, 51.21], type: "routed" },
					],
				})
				.expect(201);
			expect(response.body.visibility).toBe("private");
		});

		it("uses the owner's defaultRouteVisibility when set", async () => {
			const { user, accessToken } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			await withRequestContext(app, async () => {
				const orm = app.get(MikroORM);
				const u = await orm.em.findOneOrFail(User, { id: user.id });
				u.preferences = {
					units: "km",
					showPois: true,
					terrain3d: false,
					autoSnap: true,
					defaultActivity: "Cycling",
					selectedSports: [],
					sportSpeeds: {},
					mapStyle: "outdoors",
					overlays: { heatmap: true, contour: false, bike: true, surface: false, wind: false },
					defaultRouteVisibility: "unlisted",
				};
				await orm.em.persist(u).flush();
			});

			const response = await request(app.getHttpServer())
				.post("/api/v1/routes")
				.set("Authorization", `Bearer ${accessToken}`)
				.send({
					name: "Owner-default route",
					waypoints: [
						{ coord: [4.4, 51.2], type: "routed" },
						{ coord: [4.41, 51.21], type: "routed" },
					],
				})
				.expect(201);
			expect(response.body.visibility).toBe("unlisted");
		});

		it("an explicit visibility in the request body wins over the owner's default", async () => {
			const { accessToken } = await createTestUserWithAuth(app, { email: "alice@example.com" });
			const response = await request(app.getHttpServer())
				.post("/api/v1/routes")
				.set("Authorization", `Bearer ${accessToken}`)
				.send({
					name: "Explicit-public route",
					visibility: "public",
					waypoints: [
						{ coord: [4.4, 51.2], type: "routed" },
						{ coord: [4.41, 51.21], type: "routed" },
					],
				})
				.expect(201);
			expect(response.body.visibility).toBe("public");
		});
	});
});
