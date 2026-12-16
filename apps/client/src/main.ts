/**
 * Boot shell. Deliberately tiny: paints immediately, starts the sim worker (map
 * generation runs in parallel), then lazy-loads the three.js game view.
 */
import { SimClient, type WorldInfo } from "./sim-client.ts";

const LOCAL_PLAYER = 0;

const canvas = document.getElementById("game") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLElement;
const boot = document.getElementById("boot") as HTMLElement;

const params = new URLSearchParams(location.search);
const seed = Number.parseInt(params.get("seed") ?? "", 10);
const sim = new SimClient(
  {
    seed: Number.isFinite(seed) ? seed >>> 0 : 20261216,
    width: 128,
    height: 128,
    players: 2,
    startingSupply: 5000,
  },
  LOCAL_PLAYER,
);

const worldReady = new Promise<WorldInfo>((resolve) => {
  sim.onReady = resolve;
});

async function run(): Promise<void> {
  const [{ startGame }, info] = await Promise.all([import("./game.ts"), worldReady]);
  // Wait for the first snapshot so the camera can centre on our hub.
  while (!sim.hasSnapshot) await new Promise((r) => setTimeout(r, 10));
  await startGame(canvas, hud, sim, info, LOCAL_PLAYER);
  boot.hidden = true;
  canvas.focus();
}

run().catch((err: unknown) => {
  boot.textContent = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
