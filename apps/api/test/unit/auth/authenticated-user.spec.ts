import { describe, expect, it } from "bun:test";

import { toAuthenticatedUser } from "../../../src/auth/authenticated-user";

const user = {
	id: 7,
	email: "rider@example.com",
	name: "Rider",
	avatar: "https://example.com/a.png",
	isEmailVerified: true,
	role: "user" as const,
};

describe("toAuthenticatedUser", () => {
	it("builds a cookie session principal with no scope key", () => {
		const principal = toAuthenticatedUser(user, { authMethod: "cookie", jti: "jwt-id" });
		expect(principal).toStrictEqual({ ...user, authMethod: "cookie", jti: "jwt-id" });
		expect("scope" in principal).toBe(false);
	});

	it("builds a PAT principal carrying the token's scope", () => {
		expect(toAuthenticatedUser(user, { authMethod: "pat", jti: "42", scope: "read" })).toStrictEqual({
			...user,
			authMethod: "pat",
			jti: "42",
			scope: "read",
		});
	});

	it("copies only the principal fields, never the rest of the User", () => {
		const entity = { ...user, passwordHash: "secret", plan: "pro" };
		expect(Object.keys(toAuthenticatedUser(entity, { authMethod: "cookie", jti: "j" })).sort()).toEqual(
			["authMethod", "avatar", "email", "id", "isEmailVerified", "jti", "name", "role"].sort(),
		);
	});
});
