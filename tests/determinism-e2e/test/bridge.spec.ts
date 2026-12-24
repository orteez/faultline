import { expect, test } from "@playwright/test";

interface BridgeResult {
  crossOriginIsolated: boolean;
  transport: "SharedArrayBuffer" | "transfer";
  ticks: number;
  hashes: { tick: number; hash: number }[];
  finalTick: number;
  entityCount: number;
  maxBridgeMs: number;
  snapshotCount: number;
}

interface ClientHook {
  backend: string;
  sim: {
    transport: "SharedArrayBuffer" | "transfer";
    cur: Int32Array;
    hashes: Map<number, number>;
    maxBridgeMs: number;
    send: (commands: unknown[]) => void;
  };
}

/**
 * The render bridge must stay under 2 ms. WebKit's clock only counts whole milliseconds, so a copy that takes just over
 * 1 ms can read as exactly 2: accept that reading there, and keep the strict limit in every other browser.
 */
function expectBridgeWithinBudget(maxBridgeMs: number, browserName: string): void {
  if (browserName === "webkit") expect(maxBridgeMs).toBeLessThanOrEqual(2);
  else expect(maxBridgeMs).toBeLessThan(2);
}

test("render bridge SAB vs transfer conformance in worker harness (FL-024)", async ({ page, browserName }) => {
  await page.goto("http://127.0.0.1:4173/");
  const nonIso = await page.evaluate(() =>
    (
      window as unknown as { __runBridgeCheck: (seed: number, ticks: number) => Promise<BridgeResult> }
    ).__runBridgeCheck(42, 120),
  );

  await page.goto("http://127.0.0.1:4176/");
  const iso = await page.evaluate(() =>
    (
      window as unknown as { __runBridgeCheck: (seed: number, ticks: number) => Promise<BridgeResult> }
    ).__runBridgeCheck(42, 120),
  );

  expect(nonIso.crossOriginIsolated).toBe(false);
  expect(nonIso.transport).toBe("transfer");
  expect(iso.crossOriginIsolated).toBe(true);
  expect(iso.transport).toBe("SharedArrayBuffer");
  expect(iso.hashes.map((h) => h.tick)).toEqual([0, 50, 100]); // 0 is the setup check (ADR-0026)
  expect(iso.hashes).toEqual(nonIso.hashes);
  expect(iso.entityCount).toBe(nonIso.entityCount);
  expectBridgeWithinBudget(iso.maxBridgeMs, browserName);
  expectBridgeWithinBudget(nonIso.maxBridgeMs, browserName);
});

test("apps/client boots with both COOP/COEP OFF and ON and matches hashes (FL-024, FL-039)", async ({
  page,
  browserName,
}, testInfo) => {
  const probe = async (url: string, expectIsolated: boolean) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.removeAllListeners("pageerror");
    page.removeAllListeners("console");
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(url);
    const hasWebgl2 = await page.evaluate(() => document.createElement("canvas").getContext("webgl2") !== null);
    if (!hasWebgl2 && testInfo.project.name !== "chromium") {
      test.skip(true, `Headless WebGL2 unavailable in ${testInfo.project.name}`);
    }

    await page.waitForFunction(() => Boolean((window as unknown as { __faultline?: ClientHook }).__faultline), {
      timeout: 30_000,
    });
    await page.waitForFunction(
      () => {
        const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
        return Boolean(fl && fl.sim.cur[0] >= 100 && fl.sim.hashes.has(50) && fl.sim.hashes.has(100));
      },
      { timeout: 30_000 },
    );

    const state = await page.evaluate(() => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      const badgeHref = document.querySelector<HTMLAnchorElement>("#playtest-badge a")?.href ?? "";
      return {
        crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
        transport: fl.sim.transport,
        backend: fl.backend,
        tick: fl.sim.cur[0] ?? 0,
        hash50: fl.sim.hashes.get(50),
        hash100: fl.sim.hashes.get(100),
        maxBridgeMs: fl.sim.maxBridgeMs,
        badgeHref,
      };
    });

    // Send a no-op command burst and ensure the worker keeps advancing cleanly.
    await page.evaluate(() => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      fl.sim.send([]);
    });
    await page.waitForFunction(
      (prevTick) => {
        const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
        return Boolean(fl && fl.sim.cur[0] > prevTick);
      },
      state.tick,
      { timeout: 15_000 },
    );

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(state.crossOriginIsolated).toBe(expectIsolated);
    expect(state.transport).toBe(expectIsolated ? "SharedArrayBuffer" : "transfer");
    expectBridgeWithinBudget(state.maxBridgeMs, browserName);
    expect(state.badgeHref).toContain("playtest-feedback.yml");
    return state;
  };

  const transferRun = await probe("http://127.0.0.1:4174/?webgl&e2e&seed=20261216", false);
  const sabRun = await probe("http://127.0.0.1:4175/?webgl&e2e&seed=20261216", true);

  expect(sabRun.hash50).toBe(transferRun.hash50);
  expect(sabRun.hash100).toBe(transferRun.hash100);
});
