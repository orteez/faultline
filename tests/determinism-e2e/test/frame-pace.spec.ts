/** ADR-0040 §6 in the real client: frame times are intervals between drawn frames. */
import { expect, test } from "@playwright/test";
import { needsWebgl2 } from "./webgl2.ts";

interface PerfHook {
  summary: () => { samples: number };
  recentIntervalMs: (limit?: number) => number[];
}

test("a break in drawing is not counted as a frame's time", async ({ page }) => {
  await needsWebgl2(page);
  await page.goto("http://127.0.0.1:4174/?webgl&e2e&ai=none&seed=1");
  await page.waitForFunction(
    () => ((window as unknown as { __faultline?: { perf: PerfHook } }).__faultline?.perf.summary().samples ?? 0) > 10,
    undefined,
    { timeout: 60_000 },
  );
  const GAP_MS = 4000;
  const worst = await page.evaluate(async (gap) => {
    const { perf } = (window as unknown as { __faultline: { perf: PerfHook } }).__faultline;
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    // As on the return to a hidden tab: a long time without a frame, then the event.
    for (const until = performance.now() + gap; performance.now() < until; );
    document.dispatchEvent(new Event("visibilitychange"));
    for (let i = 0; i < 3; i++) await frame();
    return Math.max(...perf.recentIntervalMs(5));
  }, GAP_MS);
  expect(worst).toBeGreaterThan(0);
  // Half: Firefox may stamp the first frame back with a time from inside the gap, which splits it in two.
  expect(worst).toBeLessThan(GAP_MS / 2);
});
