/**
 * The quality tiers in the real client (ADR-0040, Verification). WebGL2 in the three browsers; WebGPU in Chromium where
 * it has an adapter. Small windows: CI draws these in software.
 */
import { CommandKind } from "@faultline/protocol";
import { SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";
import { expect, type Page, test } from "@playwright/test";
import { needsWebgl2 } from "./webgl2.ts";

const CLIENT = "http://127.0.0.1:4174/";
const TIERS = ["low", "med", "high"] as const;
type Tier = (typeof TIERS)[number];
/** ADR-0040 §1, on a screen with two device pixels to each CSS pixel. */
const TABLE = {
  low: { ratio: 1, detail: false, shadows: "off", map: 0 },
  med: { ratio: 1.5, detail: false, shadows: "low", map: 1024 },
  high: { ratio: 2, detail: true, shadows: "high", map: 2048 },
} as const;
const VIEWPORT = { width: 640, height: 400 };

test.use({ viewport: VIEWPORT, deviceScaleFactor: 2 });
test.beforeEach(({ page }) => needsWebgl2(page));

/** The snapshot's layout (`[tick, count, …]`, then one record per entity) and the command, for the page. */
const SNAPSHOT = {
  header: SNAPSHOT_HEADER,
  stride: SNAPSHOT_STRIDE,
  id: SnapField.Id,
  owner: SnapField.Owner,
  x: SnapField.X,
  y: SnapField.Y,
  castPower: CommandKind.CastPower,
};

interface Hook {
  backend: string;
  sim: {
    cur: Int32Array;
    hashes: Map<number, number>;
    matchState: { pendingPowers: { player: number }[] } | null;
    send: (commands: unknown[]) => void;
    setSpeed: (speed: number) => void;
    setRunning: (running: boolean) => void;
  };
  terrain: { detail: boolean };
  lighting: { level: string; sun: { castShadow: boolean; shadow: { map: { width: number } | null } } };
  units: { instances: number; blobs: { visible: boolean } };
  healthBars: { visibleCount: number };
  combatVfx: { telegraphs: { ring: { visible: boolean }; fill: { visible: boolean } }[] };
  input: { selection: { addAll: (ids: number[]) => void } };
  perf: { summary: () => { tier: string; samples: number } };
  telemetry: { tier: string; all: () => { t: string; key?: string; value?: unknown }[] };
  settingsPanel: { open: () => void; close: () => void };
}
type Client = Window & { __faultline?: Hook };

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    // The game has no icon; only a full browser asks for one.
    if (msg.type() === "error" && !msg.location().url.endsWith("/favicon.ico")) errors.push(msg.text());
  });
  return errors;
}

/** Waits until `count` more frames have been drawn. */
const frames = (page: Page, count = 3) =>
  page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, count);

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`${CLIENT}?e2e&${query}`);
  await page.waitForFunction(() => ((window as Client).__faultline?.perf.summary().samples ?? 0) > 2, undefined, {
    timeout: 60_000,
  });
}

const drawn = (page: Page) =>
  page.evaluate(() => {
    const fl = (window as Client).__faultline as Hook;
    const canvas = document.getElementById("game") as HTMLCanvasElement;
    const { sun, level } = fl.lighting;
    return {
      canvas: [canvas.width, canvas.height],
      detail: fl.terrain.detail,
      shadows: level,
      map: sun.castShadow ? (sun.shadow.map?.width ?? -1) : 0,
      discs: fl.units.blobs.visible,
      tiers: [fl.perf.summary().tier, fl.telemetry.tier],
    };
  });

const expected = (tier: Tier) => {
  const { ratio, detail, shadows, map } = TABLE[tier];
  return {
    canvas: [VIEWPORT.width * ratio, VIEWPORT.height * ratio],
    detail,
    shadows,
    map,
    discs: shadows === "off",
    tiers: [tier, tier],
  };
};

for (const backend of ["WebGL2", "WebGPU"] as const) {
  test(`${backend}: each tier starts as the table says, and tick 100 has one hash`, async ({ page }, testInfo) => {
    const webgl = backend === "WebGL2" ? "webgl&" : "";
    if (backend === "WebGPU") {
      test.skip(testInfo.project.name !== "chromium", "WebGPU is tested in Chromium only");
      await page.goto(CLIENT);
      const adapter = await page.evaluate(async () => {
        const { gpu } = navigator as unknown as { gpu?: { requestAdapter: () => Promise<unknown> } };
        return Boolean(await gpu?.requestAdapter());
      });
      test.skip(!adapter, "this machine's browser has no WebGPU adapter");
    }
    const errors = collectErrors(page);
    const hashes: number[] = [];
    for (const tier of TIERS) {
      await open(page, `${webgl}quality=${tier}&fog=1&ai=normal&seed=7`);
      await page.evaluate(() => (window as Client).__faultline?.sim.setSpeed(4));
      await page.waitForFunction(() => (window as Client).__faultline?.sim.hashes.has(100), undefined, {
        timeout: 60_000,
      });
      await frames(page);
      expect(await page.evaluate(() => (window as Client).__faultline?.backend)).toBe(backend);
      expect(await drawn(page), tier).toEqual(expected(tier));
      hashes.push(await page.evaluate(() => (window as Client).__faultline?.sim.hashes.get(100) as number));
    }
    expect(new Set(hashes).size).toBe(1);
    expect(errors).toEqual([]);
  });
}

test("every tier draws the same units, health bars and telegraphs of a match", async ({ page }) => {
  test.setTimeout(180_000);
  const errors = collectErrors(page);
  await open(page, "webgl&fog=1&leader=rook&ai=normal&seed=7&quality=low");
  // An air strike needs 60 command energy and a leader point: a minute of play.
  await page.evaluate(() => (window as Client).__faultline?.sim.setSpeed(4));
  await page.waitForFunction(() => ((window as Client).__faultline?.sim.cur[0] ?? 0) > 1300, undefined, {
    timeout: 90_000,
  });
  // Snapshot records: [tick, count, …] then `stride` ints each. Cast on one of our units, select them all, and stop the
  // clock while the strike is still on its way.
  await page.evaluate(async (layout) => {
    const { sim, input } = (window as Client).__faultline as Hook;
    sim.setSpeed(1);
    let cell: [number, number] | null = null;
    for (let i = 0; i < (sim.cur[1] as number); i++) {
      const at = layout.header + i * layout.stride;
      if (sim.cur[at + layout.owner] !== 0) continue;
      input.selection.addAll([sim.cur[at + layout.id] as number]);
      cell ??= [(sim.cur[at + layout.x] as number) >> 17, (sim.cur[at + layout.y] as number) >> 17];
    }
    const [cx, cy] = cell as [number, number];
    sim.send([{ kind: layout.castPower, player: 0, slot: 0, cx, cy, cx2: cx, cy2: cy }]);
    const until = performance.now() + 10_000;
    while (!sim.matchState?.pendingPowers.some((p) => p.player === 0)) {
      if (performance.now() > until) throw new Error("the power was not cast");
      await new Promise((r) => setTimeout(r, 5));
    }
    sim.setRunning(false);
  }, SNAPSHOT);
  await frames(page, 5);

  const seen = () =>
    page.evaluate(() => {
      const fl = (window as Client).__faultline as Hook;
      return {
        tick: fl.sim.cur[0],
        units: fl.units.instances,
        healthBars: fl.healthBars.visibleCount,
        telegraphs: fl.combatVfx.telegraphs.filter((t) => t.ring.visible && t.fill.visible).length,
      };
    });
  const first = await seen();
  expect(first.units).toBeGreaterThan(0);
  expect(first.healthBars).toBeGreaterThan(0);
  expect(first.telegraphs).toBeGreaterThan(0);

  // Through the settings panel, to every tier and back, so that shadows go both off and on.
  await page.evaluate(() => (window as Client).__faultline?.settingsPanel.open());
  for (const tier of ["med", "high", "low", "high", "med", "low"] as const) {
    await page.selectOption('[data-setting="quality"]', tier);
    await frames(page);
    expect(await drawn(page), tier).toEqual(expected(tier));
    expect(await seen(), tier).toEqual(first);
  }
  expect(errors).toEqual([]);
});

test("?quality is for one page load: it is shown, not saved", async ({ page }) => {
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem("faultline.settings.v1") ?? "{}"));
  const setting = page.locator('[data-setting="quality"]');
  await open(page, "webgl&ai=none&quality=low");
  await page.evaluate(() => (window as Client).__faultline?.settingsPanel.open());
  await expect(setting).toHaveValue("low");
  // Another setting is saved; the override is not saved with it.
  await page.selectOption('[data-setting="shadows"]', "low");
  expect(await stored()).toMatchObject({ quality: "auto", shadows: "low" });
  await frames(page);
  // Shadows override the tier's columns, not its pixel ratio.
  expect(await drawn(page)).toMatchObject({ canvas: [640, 400], shadows: "low", map: 1024, detail: false });
  await page.selectOption('[data-setting="quality"]', "high");
  await page.selectOption('[data-setting="shadows"]', "auto");
  expect(await stored()).toMatchObject({ quality: "high", shadows: "auto" });
  const logged = await page.evaluate(() =>
    (window as Client).__faultline?.telemetry
      .all()
      .filter((e) => e.t === "setting")
      .map((e) => `${e.key}=${e.value}`),
  );
  expect(logged).toEqual(["shadows=low", "quality=high", "shadows=auto"]);
  await open(page, "webgl&ai=none");
  await frames(page);
  expect(await drawn(page)).toEqual(expected("high"));
});

test("a screen with another pixel ratio is drawn at that ratio", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "only Chromium can change a page's pixel ratio");
  // The game must not hear of a resize: a window keeps its size when it moves to another screen. Registered before the
  // game's listener, so that it can stop it.
  await page.addInitScript(() => addEventListener("resize", (e) => e.stopImmediatePropagation()));
  await open(page, "webgl&ai=none&quality=high");
  const cdp = await page.context().newCDPSession(page);
  // Emulation tells the page's media queries only when the size changes too, hence the one pixel; and not on a new
  // session's first override, hence the one that changes nothing.
  for (const [width, ratio] of [
    [640, 2],
    [641, 1],
    [640, 2],
  ] as const) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: VIEWPORT.height,
      deviceScaleFactor: ratio,
      mobile: false,
    });
    await page.waitForFunction(
      (drawnWidth) => (document.getElementById("game") as HTMLCanvasElement).width === drawnWidth,
      VIEWPORT.width * ratio,
      { timeout: 15_000 },
    );
  }
});
