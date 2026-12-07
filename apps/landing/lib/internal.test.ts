import { afterEach, describe, expect, it } from "bun:test";

import { INTERNAL_REQUEST_HEADER } from "@routess/core";

import { internalHeaders } from "./internal";

const realKey = process.env.INTERNAL_KEY;

describe("internalHeaders", () => {
	afterEach(() => {
		if (realKey === undefined) delete process.env.INTERNAL_KEY;
		else process.env.INTERNAL_KEY = realKey;
	});

	it("sends the key under the header the API's throttler reads", () => {
		process.env.INTERNAL_KEY = "k3y";
		expect(internalHeaders()).toEqual({ [INTERNAL_REQUEST_HEADER]: "k3y" });
		expect(internalHeaders()).toEqual({ "x-routess-internal": "k3y" });
	});

	it("sends nothing when no key is configured", () => {
		delete process.env.INTERNAL_KEY;
		expect(internalHeaders()).toEqual({});
		process.env.INTERNAL_KEY = "";
		expect(internalHeaders()).toEqual({});
	});
});
