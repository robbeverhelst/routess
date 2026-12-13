import { expect, type Page, test } from "@playwright/test";

import { FakeRoutess } from "./fake-routess";

// routess#377: a fresh visitor with zero routes must be able to import a GPX
// from the first screen, without planning something first.

const SHOTS_DIR = process.env.E2E_SHOTS_DIR;

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="e2e" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Ghent loop</name><trkseg>
    <trkpt lat="51.0543" lon="3.7174"></trkpt>
    <trkpt lat="51.0560" lon="3.7210"></trkpt>
    <trkpt lat="51.0580" lon="3.7250"></trkpt>
  </trkseg></trk>
</gpx>`;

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
		if (viewport.name === "desktop") await expect(page.getByText("Waypoints · 0")).toBeVisible();

		await importButton.click();
		await expect(page.getByText("Import route", { exact: true })).toBeVisible();

		// Finish the import: the route lands in the planner, so the empty state
		// (and on mobile the first-run choices) gives way to the waypoints.
		await page.locator("input[type=file]").setInputFiles({
			name: "ghent-loop.gpx",
			mimeType: "application/gpx+xml",
			buffer: Buffer.from(GPX),
		});
		await page.getByRole("button", { name: "Import 1 route" }).click();
		await expect(page.getByText("Route imported", { exact: true })).toBeVisible();
		await expect(page.getByText("Import route", { exact: true })).toHaveCount(0);
		if (viewport.name === "mobile") {
			await expect(page.getByRole("button", { name: "Draw it myself" })).toHaveCount(0);
		} else {
			await expect(page.getByText("Waypoints · 0")).toHaveCount(0);
		}
	});
}
