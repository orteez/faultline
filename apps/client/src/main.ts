/**
 * Boot shell. Deliberately tiny: paints immediately, resolves map/leader/AI options,
 * starts the sim worker (map generation runs in parallel), then lazy-loads three.js + HUD.
 */
import type { BiomeId } from "@faultline/art-tokens";
import type { SimConfig } from "@faultline/sim";
import { pickLoreTip } from "./lore-tips.ts";
import { SimClient, type WorldInfo } from "./sim-client.ts";

const LOCAL_PLAYER = 0;
const VALID_LEADERS = new Set(["terra", "rook", "kade", "sylva", "mara", "vex"]);
const VANGUARD_LEADERS = new Set(["terra", "rook", "kade"]);
const VALID_BOTS = new Set(["terraformer", "rush", "boom", "turtle", "none"]);

const bootStartMs = performance.now();

const canvas = document.getElementById("game") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLElement;
const boot = document.getElementById("boot") as HTMLElement;

const params = new URLSearchParams(location.search);
const seed = Number.parseInt(params.get("seed") ?? "", 10);
const resolvedSeed = Number.isFinite(seed) ? seed >>> 0 : 20261216;
const benchParam = params.get("bench");
const isBenchUnits300 = benchParam === "units300";

const rawLeader = (params.get("leader") ?? "terra").toLowerCase();
const playerLeader = VALID_LEADERS.has(rawLeader) ? rawLeader : "terra";
const aiLeader = VANGUARD_LEADERS.has(playerLeader) ? "mara" : "rook";

const rawAi = (params.get("ai") ?? (isBenchUnits300 ? "none" : "terraformer")).toLowerCase();
const aiBot = VALID_BOTS.has(rawAi) ? rawAi : "terraformer";

const requestedMap = params.get("map") ?? (isBenchUnits300 ? "procedural" : "sunlit-canyon");

boot.textContent = `FAULTLINE · loading…\n${pickLoreTip(resolvedSeed)}`;
boot.style.whiteSpace = "pre-line";
boot.style.textAlign = "center";
boot.style.padding = "0 24px";

interface ResolvedBoot {
  config: SimConfig;
  mapId: string;
  biome: BiomeId;
}

async function resolveBoot(): Promise<ResolvedBoot> {
  const players = [
    { leader: playerLeader, team: 0 },
    { leader: aiLeader, team: 1 },
  ];
  const baseConfig: SimConfig = {
    seed: resolvedSeed,
    width: 128,
    height: 128,
    players,
    startingSupply: 600,
    allowUnitlessTerraform: true,
  };

  if (requestedMap === "playtest") {
    const { readPlaytestMap } = await import("./playtest.ts");
    const pt = await readPlaytestMap();
    if (!pt) {
      console.warn("?map=playtest but no map was handed over; using a procedural map");
      return { config: baseConfig, mapId: "procedural", biome: "canyon" };
    }
    document.title = `Playtest: ${pt.id} · Faultline`;
    const ptPlayers = Array.from({ length: pt.players }, (_, i) => ({
      leader: i === 0 ? playerLeader : aiLeader,
      team: i % 2,
    }));
    return {
      config: { ...baseConfig, width: pt.map.width, height: pt.map.height, players: ptPlayers, map: pt.map },
      mapId: pt.id,
      biome: "canyon",
    };
  }

  if (requestedMap !== "procedural") {
    const { loadStarterMap } = await import("./map-loader.ts");
    const loaded = await loadStarterMap(requestedMap);
    if (loaded) {
      document.title = `${loaded.name} · Faultline`;
      const mapPlayers = Array.from({ length: loaded.players }, (_, i) => ({
        leader: i % 2 === 0 ? playerLeader : aiLeader,
        team: i % 2,
      }));
      return {
        config: {
          ...baseConfig,
          width: loaded.map.width,
          height: loaded.map.height,
          players: mapPlayers,
          map: loaded.map,
        },
        mapId: loaded.id,
        biome: loaded.biome,
      };
    }
  }

  return { config: baseConfig, mapId: "procedural", biome: "canyon" };
}

const resolved = await resolveBoot();
const sim = new SimClient(resolved.config, LOCAL_PLAYER, {
  aiPlayers: aiBot === "none" ? undefined : [{ slot: 1, bot: aiBot, intervalTicks: 10 }],
  benchScene: isBenchUnits300 ? "units300" : undefined,
  biome: resolved.biome,
});

const worldReady = new Promise<WorldInfo>((resolve) => {
  sim.onReady = resolve;
});

async function run(): Promise<void> {
  const [{ startGame }, info] = await Promise.all([import("./game.ts"), worldReady]);
  while (!sim.hasSnapshot) await new Promise((r) => setTimeout(r, 10));
  await startGame(canvas, hud, sim, info, LOCAL_PLAYER, {
    bootStartMs,
    biome: resolved.biome,
    mapId: resolved.mapId,
    leaderId: playerLeader,
    aiBot,
  });
  boot.hidden = true;
  canvas.focus();
}

run().catch((err: unknown) => {
  boot.textContent = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
