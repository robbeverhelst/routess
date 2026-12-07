import { expect, type Page, test } from "@playwright/test";

import { FakeRoutess } from "./fake-routess";

// routess#377: a fresh visitor with zero routes must be able to import a GPX
// from the first screen, without planning something first.

const SHOTS_DIR = process.env.E2E_SHOTS_DIR;

async function setUp(page: Page) {
	const baseURL = test.info().project.use.baseURL;
	if (!baseURL) throw new Error("baseURL is not configured");
	const fake = new FakeRoutess(new URL(baseURL).origin, { savedRoutes: 0 });
	await fake.install(page.context());
	return fake;
}

for (const viewport of [
	{ name: "desktop", width: 1440, height: 900 },
	{ name: "mobile", width: 390, height: 844 },
]) {
	test(`a fresh visitor can import a GPX from the first screen (${viewport.name})`, async ({ page }) => {
		await page.setViewportSize({ width: viewport.width, height: viewport.height });
		await setUp(page);
		await page.goto("/");
		await page.getByRole("button", { name: "Continue without an account" }).click();

		const importButton = page.getByRole("button", { name: "Import GPX" }).first();
		if (SHOTS_DIR) {
			await page.waitForTimeout(1500);
			await page.screenshot({ path: `${SHOTS_DIR}/${viewport.name}-${viewport.width}.png` });
		}
		await expect(importButton).toBeVisible();

		await importButton.click();
		await expect(page.getByText("Import route", { exact: true })).toBeVisible();
	});
}
