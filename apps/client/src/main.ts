/**
 * Boot shell. Deliberately tiny: paints immediately, starts the sim worker (map
 * generation runs in parallel), then lazy-loads the three.js game view.
 */
import type { SimConfig } from "@faultline/sim";
import { pickLoreTip } from "./lore-tips.ts";
import { SimClient, type WorldInfo } from "./sim-client.ts";

const LOCAL_PLAYER = 0;
const bootStartMs = performance.now();

const canvas = document.getElementById("game") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLElement;
const boot = document.getElementById("boot") as HTMLElement;

const params = new URLSearchParams(location.search);
const seed = Number.parseInt(params.get("seed") ?? "", 10);
const resolvedSeed = Number.isFinite(seed) ? seed >>> 0 : 20261216;
boot.textContent = `FAULTLINE · loading…\n${pickLoreTip(resolvedSeed)}`;
boot.style.whiteSpace = "pre-line";
boot.style.textAlign = "center";
boot.style.padding = "0 24px";

const baseConfig: SimConfig = {
  seed: resolvedSeed,
  width: 128,
  height: 128,
  players: 2,
  startingSupply: 5000,
};

/** ?map=playtest → the map handed over by the Map Builder (lazy chunk; procedural map otherwise). */
async function simConfig(): Promise<SimConfig> {
  if (params.get("map") !== "playtest") return baseConfig;
  const { readPlaytestMap } = await import("./playtest.ts");
  const pt = await readPlaytestMap();
  if (!pt) {
    console.warn("?map=playtest but no map was handed over; using a procedural map");
    return baseConfig;
  }
  document.title = `Playtest: ${pt.id} · Faultline`;
  return { ...baseConfig, width: pt.map.width, height: pt.map.height, players: pt.players, map: pt.map };
}

const sim = new SimClient(await simConfig(), LOCAL_PLAYER);

const worldReady = new Promise<WorldInfo>((resolve) => {
  sim.onReady = resolve;
});

async function run(): Promise<void> {
  const [{ startGame }, info] = await Promise.all([import("./game.ts"), worldReady]);
  // Wait for the first snapshot so the camera can centre on our hub.
  while (!sim.hasSnapshot) await new Promise((r) => setTimeout(r, 10));
  await startGame(canvas, hud, sim, info, LOCAL_PLAYER, bootStartMs);
  boot.hidden = true;
  canvas.focus();
}

run().catch((err: unknown) => {
  boot.textContent = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
