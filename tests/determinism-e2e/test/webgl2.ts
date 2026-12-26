import { type Page, test } from "@playwright/test";

/** Skips the test where the browser cannot draw the client at all, as Firefox on CI. Chromium must always draw. */
export async function needsWebgl2(page: Page): Promise<void> {
  const { name } = test.info().project;
  if (name === "chromium") return;
  await page.goto("about:blank");
  const has = await page.evaluate(() => document.createElement("canvas").getContext("webgl2") !== null);
  test.skip(!has, `Headless WebGL2 unavailable in ${name}`);
}
