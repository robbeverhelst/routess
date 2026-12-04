import { describe, expect, test } from "bun:test";

import { apexUrl } from "./apex-url";

describe("apexUrl", () => {
	test("www goes to the https apex without the pod's port, path and query kept", () => {
		expect(apexUrl("www.routess.com", "http://www.routess.com:8080/compare?x=1").href).toBe(
			"https://routess.com/compare?x=1",
		);
		expect(apexUrl("www.routess.be:8080", "http://localhost:8080/").href).toBe("https://routess.be/");
	});
});
