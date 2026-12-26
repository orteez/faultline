/**
 * The disaster's zone in the real client (ADR-0041, Verification), WebGL2 in the three browsers. A replay of an idle
 * Chaos match on Sunlit Canyon is built in the page: seed 58 warns of a flood from tick 1439 to the strike at 1839.
 */
import { expect, type Page, test } from "@playwright/test";
import { needsWebgl2 } from "./webgl2.ts";

const CLIENT = "http://127.0.0.1:4174/";
const SEED = 58;
const STRIKE = 1839;
const MID_WARNING = 1600;

// Small: CI draws this in software.
test.use({ viewport: { width: 320, height: 200 } });
test.beforeEach(({ page }) => needsWebgl2(page));

interface Hook {
  sim: {
    cur: Int32Array;
    seekReplay: (tick: number) => Promise<{ tick: number; hash: number }>;
    setRunning: (running: boolean) => void;
  };
  rts: { targetX: number; targetZ: number; updateSettings: (s: { reducedMotion: boolean }) => void };
  disasterOverlay: {
    zone: { hit: Int32Array; low: Int32Array } | null;
    vertexCount: number;
    mesh: {
      geometry: { getAttribute: (name: string) => { array: Float32Array } };
      material: { visible: boolean; opacity: number };
    };
  };
}
/** The page's window, once `open` has waited for the client's hook. */
type Client = Window & { __faultline: Hook };

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.location().url.endsWith("/favicon.ico")) errors.push(msg.text());
  });
  return errors;
}

const frames = (page: Page, count = 2) =>
  page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, count);

/** Puts the replay where the client looks for it, and returns the state hash of the same match run without drawing. */
async function prepareReplay(page: Page, hashAt?: number): Promise<number> {
  // A module of the client's: its origin, without the game.
  await page.goto(`${CLIENT}src/lore-tips.ts`);
  return page.evaluate(
    async ({ seed, hashAt }) => {
      // Maps are fetched relative to the page.
      history.replaceState(null, "", "/");
      // Served by Vite; the test's own compiler must not follow them.
      const load = (path: string) => import(/* @vite-ignore */ path);
      const [{ proposeDescriptor, matchConfig }, { loadStarterMap }, flr] = await Promise.all([
        load("/src/sim-config.ts"),
        load("/src/map-loader.ts"),
        load("/src/replay/flr.ts"),
      ]);
      const map = await loadStarterMap("sunlit-canyon");
      const descriptor = proposeDescriptor({
        matchId: "local",
        seed,
        map: { id: map.id, hash: map.hash },
        slots: [
          { leader: "terra", team: 0 },
          { leader: "sylva", team: 1 },
        ],
        disasters: "chaos",
        fog: false,
      });
      const { Sim } = await load("/@id/@faultline/sim");
      const sim = new Sim(matchConfig(descriptor, map));
      flr.storePendingReplay(
        await flr.encodeReplayFile({
          descriptor,
          startedAtUnixMs: 0,
          names: [],
          turns: [],
          checkpoints: [{ tick: 0, hash: sim.stateHash() }],
          endTick: 3000,
          result: 0,
          winnerTeam: -1,
          finalHash: 0,
        }),
      );
      if (hashAt === undefined) return 0;
      while (sim.tick < hashAt) sim.step([]);
      return sim.stateHash() as number;
    },
    { seed: SEED, hashAt },
  );
}

/** Opens the replay, paused, looking at the flood. */
async function open(page: Page, query = ""): Promise<void> {
  await page.goto(`${CLIENT}?e2e&webgl&replay=1${query}`);
  await page.waitForFunction(() => Boolean((window as unknown as Client).__faultline), undefined, { timeout: 60_000 });
  // The HUD would cover most of so small a window.
  await page.addStyleTag({ content: "body > :not(canvas) { display: none !important; }" });
  await page.evaluate(() => {
    const fl = (window as unknown as Client).__faultline as Hook;
    fl.sim.setRunning(false);
    // Cell 100, 96.
    fl.rts.targetX = 201;
    fl.rts.targetZ = 193;
  });
  await frames(page);
}

const seek = async (page: Page, tick: number): Promise<number> => {
  const hash = await page.evaluate(
    async (t) => (await (window as unknown as Client).__faultline.sim.seekReplay(t)).hash,
    tick,
  );
  await frames(page);
  return hash;
};

/** What the overlay draws: the cells, and a sum over its vertices. */
const drawn = (page: Page) =>
  page.evaluate(() => {
    const overlay = (window as unknown as Client).__faultline.disasterOverlay;
    if (!overlay.zone) return null;
    const position = overlay.mesh.geometry.getAttribute("position").array;
    let sum = 0;
    for (let i = 0; i < overlay.vertexCount * 3; i++) sum = (sum * 31 + Math.round((position[i] as number) * 100)) | 0;
    return {
      hit: overlay.zone.hit.length,
      low: overlay.zone.low.length,
      vertices: overlay.vertexCount,
      sum,
      opacity: overlay.mesh.material.opacity,
    };
  });

/** Bone pixels on screen with the overlay, less those without it. */
async function bonePixels(page: Page): Promise<number> {
  const shot = async (visible: boolean): Promise<number> => {
    await page.evaluate((v) => {
      (window as unknown as Client).__faultline.disasterOverlay.mesh.material.visible = v;
    }, visible);
    await frames(page);
    const png = (await page.screenshot()).toString("base64");
    return page.evaluate(async (data) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      context.drawImage(image, 0, 0);
      const rgba = context.getImageData(0, 0, image.width, image.height).data;
      let bone = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        // #f4f1ea
        const off = (k: number, want: number) => Math.abs((rgba[i + k] as number) - want);
        if (off(0, 244) < 9 && off(1, 241) < 9 && off(2, 234) < 9) bone++;
      }
      return bone;
    }, png);
  };
  const without = await shot(false);
  const withIt = await shot(true);
  return withIt - without;
}

// One test and one replay: every page load here is seconds of CI time.
test("the zone shows on every tier, is the same after a seek, holds when paused and goes with the strike", async ({
  page,
}) => {
  const hash = await prepareReplay(page, MID_WARNING);
  // From here: Firefox complains about the bare module the replay was built on.
  const errors = collectErrors(page);

  // Three pages that join mid-warning.
  const joined = [];
  for (const tier of ["low", "med", "high"]) {
    await open(page, `&t=${MID_WARNING}&quality=${tier}`);
    joined.push(await drawn(page));
    expect(await bonePixels(page), tier).toBeGreaterThan(150);
  }
  const zone = joined[0] as NonNullable<Awaited<ReturnType<typeof drawn>>>;
  expect(zone.hit).toBeGreaterThan(1000);
  expect(zone.low).toBeGreaterThan(100);
  // The tier changes nothing about the marking.
  expect(joined).toEqual([zone, zone, zone]);

  // A second after the strike there is nothing left of it.
  await seek(page, STRIKE + 40);
  expect(await drawn(page)).toBeNull();
  // Nothing but the water moving between the two pictures.
  expect(Math.abs(await bonePixels(page))).toBeLessThan(20);

  // The one thing that moves is the fade after the strike: paused it stands still.
  await seek(page, STRIKE + 5);
  const fading = await drawn(page);
  expect(fading?.opacity).toBeGreaterThan(0);
  expect(fading?.opacity).toBeLessThan(1);
  await frames(page, 10);
  expect(await drawn(page)).toEqual(fading);
  await page.evaluate(() => (window as unknown as Client).__faultline.sim.setRunning(true));
  await page.waitForFunction(() => (window as unknown as Client).__faultline.disasterOverlay.zone === null);

  // Seeking back shows what joining showed, with reduced motion too, and the drawn match is the headless one.
  await page.evaluate(() => {
    const fl = (window as unknown as Client).__faultline as Hook;
    fl.sim.setRunning(false);
    fl.rts.updateSettings({ reducedMotion: true });
  });
  expect(await seek(page, MID_WARNING)).toBe(hash);
  expect(await drawn(page)).toEqual(zone);
  expect(errors).toEqual([]);
});
