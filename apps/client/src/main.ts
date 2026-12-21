/**
 * Boot shell. Deliberately tiny: paints immediately, resolves map/leader/AI/replay/online options,
 * starts the sim worker (map generation runs in parallel), then lazy-loads three.js + HUD.
 */
import type { BiomeId } from "@faultline/art-tokens";
import { CONTENT_VERSION } from "@faultline/content";
import type {
  DesyncControlMessage,
  InputDelayControlMessage,
  QuickPingControlMessage,
  ResumeStateControlMessage,
  SnapshotRequestControlMessage,
  TurnPacket,
  WelcomeMessage,
} from "@faultline/protocol";
import { type RecordedTurn, SIM_VERSION, type SimConfig } from "@faultline/sim";
import { pickLoreTip } from "./lore-tips.ts";
import type { RelayClient } from "./net/relay-client.ts";
import { type ClientReplayDoc, parseTimeParam } from "./replay/client-replay.ts";
import { SimClient, type WorldInfo } from "./sim-client.ts";
import type { MatchMode } from "./ui/match-hud.ts";

const DEFAULT_LOCAL_PLAYER = 0;
const SPECTATOR_PLAYER_ID = 0xfe;
const VALID_LEADERS = new Set(["terra", "rook", "kade", "sylva", "mara", "vex"]);
const VANGUARD_LEADERS = new Set(["terra", "rook", "kade"]);
const VANGUARD_ROSTER = ["terra", "rook", "kade"] as const;
const VERDANT_ROSTER = ["mara", "sylva", "vex"] as const;
const VALID_BOTS = new Set(["easy", "normal", "hard", "brutal", "terraformer", "rush", "boom", "turtle", "none"]);
const TWO_PLAYER_MAPS = new Set(["sunlit-canyon", "crystal-marsh"]);

function buildTeamPlayers(count: number, playerLeader: string): { leader: string; team: number }[] {
  const isVanguard = VANGUARD_LEADERS.has(playerLeader);
  const allyPool = (isVanguard ? VANGUARD_ROSTER : VERDANT_ROSTER).filter((l) => l !== playerLeader);
  const enemyPool = isVanguard ? VERDANT_ROSTER : VANGUARD_ROSTER;
  const team0Count = Math.ceil(count / 2);
  let allyIdx = 0;
  let enemyIdx = 0;
  return Array.from({ length: count }, (_, i) => {
    if (i < team0Count) {
      const leader = i === 0 ? playerLeader : (allyPool[allyIdx++ % allyPool.length] ?? playerLeader);
      return { leader, team: 0 };
    }
    const leader = enemyPool[enemyIdx++ % enemyPool.length] ?? (isVanguard ? "mara" : "rook");
    return { leader, team: 1 };
  });
}

const bootStartMs = performance.now();

const canvas = document.getElementById("game") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLElement;
const boot = document.getElementById("boot") as HTMLElement;

const params = new URLSearchParams(location.search);
const seed = Number.parseInt(params.get("seed") ?? "", 10);
const resolvedSeed = Number.isFinite(seed) ? seed >>> 0 : 20261216;
const benchParam = params.get("bench");
const isBenchUnits300 = benchParam === "units300";
const isReplayMode = params.get("replay") === "1";
const replayIdParam = params.get("replayId");
const timeParam = params.get("t");
const joinParam = params.get("join");
const matchParam = params.get("match");
const isSpectatorParam = params.get("spectate") === "1";
const relayUrlParam = params.get("relay") ?? "ws://localhost:8080/ws";
const tokenParam = params.get("token") ?? "";
const apiUrlParam = params.get("api") ?? "http://localhost:8081";

const rawMode = (params.get("mode") ?? "1v1").toLowerCase();
const initialMode: MatchMode = rawMode === "coop" || rawMode === "2v2" ? rawMode : "1v1";

const rawLeader = (params.get("leader") ?? "terra").toLowerCase();
const playerLeader = VALID_LEADERS.has(rawLeader) ? rawLeader : "terra";

const rawAi = (
  params.get("ai") ??
  (isBenchUnits300 || isReplayMode || replayIdParam || matchParam || joinParam || isSpectatorParam ? "none" : "normal")
).toLowerCase();
const aiBot = VALID_BOTS.has(rawAi) ? rawAi : "normal";

const rawDisasters = (params.get("disasters") ?? "").toLowerCase();
const disastersMode: "off" | "light" | "chaos" =
  rawDisasters === "off" || rawDisasters === "light" || rawDisasters === "chaos"
    ? rawDisasters
    : isBenchUnits300 || isReplayMode || replayIdParam
      ? "off"
      : "light";

const initialRequestedMap =
  params.get("map") ??
  (isBenchUnits300 || isReplayMode || replayIdParam
    ? "procedural"
    : initialMode === "2v2" || initialMode === "coop"
      ? "snow-ridge"
      : "sunlit-canyon");

boot.textContent = `FAULTLINE · loading…\n${pickLoreTip(resolvedSeed)}`;
boot.style.whiteSpace = "pre-line";
boot.style.textAlign = "center";
boot.style.padding = "0 24px";

export interface EarlyRelayEvents {
  desync: DesyncControlMessage | null;
  quickPings: QuickPingControlMessage[];
  snapshotRequests: SnapshotRequestControlMessage[];
  resume: { snapshotBytes: Uint8Array; bufferedTurns: TurnPacket[]; meta: ResumeStateControlMessage } | null;
}

interface ResolvedBoot {
  config: SimConfig;
  mapId: string;
  biome: BiomeId;
  localPlayer: number;
  matchMode: MatchMode;
  isSpectator: boolean;
  replayDoc?: ClientReplayDoc;
  replayTurns?: RecordedTurn[];
  relay?: RelayClient;
  welcome?: WelcomeMessage;
  resolvedMatchId?: string;
  earlyTurns: TurnPacket[];
  earlyInputDelay: InputDelayControlMessage | null;
  earlyEvents: EarlyRelayEvents;
}

async function resolveBoot(): Promise<ResolvedBoot> {
  const earlyTurns: TurnPacket[] = [];
  let earlyInputDelay: InputDelayControlMessage | null = null;
  const earlyEvents: EarlyRelayEvents = {
    desync: null,
    quickPings: [],
    snapshotRequests: [],
    resume: null,
  };

  if (replayIdParam) {
    const [{ ApiClient }, { parseClientReplay }] = await Promise.all([
      import("./net/api-client.ts"),
      import("./replay/client-replay.ts"),
    ]);
    try {
      const api = new ApiClient({ baseUrl: apiUrlParam });
      const bytes = await api.getReplay(replayIdParam);
      const doc = parseClientReplay(new TextDecoder().decode(bytes));
      document.title = `Replay: ${doc.name} · Faultline`;
      return {
        config: {
          seed: doc.seed,
          width: doc.config.width,
          height: doc.config.height,
          players: doc.config.players,
          startingSupply: doc.config.startingSupply,
          chargeTerraform: doc.config.chargeTerraform,
          disasters: doc.config.disasters ?? "off",
        },
        mapId: doc.name,
        biome: "canyon",
        localPlayer: DEFAULT_LOCAL_PLAYER,
        matchMode: doc.config.players === 4 ? "2v2" : "1v1",
        isSpectator: false,
        replayDoc: doc,
        replayTurns: doc.commands,
        earlyTurns,
        earlyInputDelay,
        earlyEvents,
      };
    } catch (err) {
      console.warn(`?replayId=${replayIdParam} failed to load; starting normal match`, err);
    }
  }

  if (isReplayMode) {
    const { parseClientReplay, REPLAY_STORAGE_KEY } = await import("./replay/client-replay.ts");
    const raw = (() => {
      try {
        return sessionStorage.getItem(REPLAY_STORAGE_KEY);
      } catch {
        return null;
      }
    })();
    if (raw) {
      try {
        const doc = parseClientReplay(raw);
        document.title = `Replay: ${doc.name} · Faultline`;
        return {
          config: {
            seed: doc.seed,
            width: doc.config.width,
            height: doc.config.height,
            players: doc.config.players,
            startingSupply: doc.config.startingSupply,
            chargeTerraform: doc.config.chargeTerraform,
            disasters: doc.config.disasters ?? "off",
          },
          mapId: doc.name,
          biome: "canyon",
          localPlayer: DEFAULT_LOCAL_PLAYER,
          matchMode: doc.config.players === 4 ? "2v2" : "1v1",
          isSpectator: false,
          replayDoc: doc,
          replayTurns: doc.commands,
          earlyTurns,
          earlyInputDelay,
          earlyEvents,
        };
      } catch (err) {
        console.warn("?replay=1 failed to parse pending replay; starting normal match", err);
      }
    }
  }

  let resolvedMatchId = matchParam ?? undefined;
  let resolvedRelayUrl = relayUrlParam;
  let resolvedToken = tokenParam;
  let requestedMap = initialRequestedMap;
  let matchMode: MatchMode = initialMode;

  if (!resolvedMatchId && joinParam) {
    boot.textContent = `FAULTLINE · joining lobby ${joinParam}…`;
    const { ApiClient } = await import("./net/api-client.ts");
    const api = new ApiClient({ baseUrl: apiUrlParam });
    await api.ensureGuest();
    const joined = await api.joinMatch(joinParam, {
      simVersion: SIM_VERSION,
      contentVersion: CONTENT_VERSION,
    });
    resolvedMatchId = joined.matchId;
    resolvedRelayUrl = joined.relayUrl;
    resolvedToken = joined.ticket;
    if (joined.maxPlayers === 4 || joined.mode === "2v2") {
      matchMode = "2v2";
      if (!params.has("map")) requestedMap = "snow-ridge";
    }
    if (joined.mapId && !params.has("map")) requestedMap = joined.mapId;
  }

  let relay: RelayClient | undefined;
  let welcome: WelcomeMessage | undefined;
  let matchSeed = resolvedSeed;
  let localPlayer = DEFAULT_LOCAL_PLAYER;
  let onlinePlayerCount: number | undefined;
  let isSpectator = isSpectatorParam;
  if (resolvedMatchId) {
    boot.textContent = `FAULTLINE · connecting to match ${resolvedMatchId}…`;
    const { RelayClient: RelayClientCtor, rejectReasonMessage } = await import("./net/relay-client.ts");
    let welcomeResolve: ((w: WelcomeMessage) => void) | undefined;
    let welcomeReject: ((err: Error) => void) | undefined;
    const welcomePromise = new Promise<WelcomeMessage>((resolve, reject) => {
      welcomeResolve = resolve;
      welcomeReject = reject;
    });
    relay = new RelayClientCtor({
      relayUrl: resolvedRelayUrl,
      matchId: resolvedMatchId,
      token: resolvedToken,
      role: isSpectatorParam ? "spectator" : "player",
      simVersion: SIM_VERSION,
      contentVersion: CONTENT_VERSION,
      onWelcome: (w) => welcomeResolve?.(w),
      onReject: (r) => welcomeReject?.(new Error(rejectReasonMessage(r.reason))),
      onTurn: (t) => earlyTurns.push(t),
      onInputDelay: (m) => {
        earlyInputDelay = m;
      },
      onDesync: (m) => {
        earlyEvents.desync = m;
      },
      onQuickPing: (m) => earlyEvents.quickPings.push(m),
      onSnapshotRequest: (m) => earlyEvents.snapshotRequests.push(m),
      onResume: (snapshotBytes, bufferedTurns, meta) => {
        earlyEvents.resume = { snapshotBytes, bufferedTurns, meta };
      },
    });
    relay.connect();
    welcome = await welcomePromise;
    matchSeed = welcome.descriptor.seed >>> 0;
    onlinePlayerCount = welcome.descriptor.slots.length;
    isSpectator = isSpectatorParam || welcome.playerId === SPECTATOR_PLAYER_ID;
    localPlayer = isSpectator ? DEFAULT_LOCAL_PLAYER : welcome.playerId;
    if (onlinePlayerCount === 4 && matchMode === "1v1") {
      matchMode = "2v2";
      if (!params.has("map")) requestedMap = "snow-ridge";
    }
    document.title = isSpectator ? `Spectating ${resolvedMatchId} · Faultline` : `Match ${resolvedMatchId} · Faultline`;
  }

  const wantsTeam4 = matchMode === "2v2" || matchMode === "coop";
  if (wantsTeam4 && TWO_PLAYER_MAPS.has(requestedMap)) {
    requestedMap = "snow-ridge";
  }

  const count = onlinePlayerCount ?? (wantsTeam4 ? 4 : 2);
  const players = buildTeamPlayers(count, playerLeader);
  const baseConfig: SimConfig = {
    seed: matchSeed,
    width: 128,
    height: 128,
    players,
    startingSupply: 600,
    allowUnitlessTerraform: true,
    disasters: disastersMode,
  };

  if (requestedMap === "playtest") {
    const { readPlaytestMap } = await import("./playtest.ts");
    const pt = await readPlaytestMap();
    if (!pt) {
      console.warn("?map=playtest but no map was handed over; using a procedural map");
      return {
        config: baseConfig,
        mapId: "procedural",
        biome: "canyon",
        localPlayer,
        matchMode,
        isSpectator,
        relay,
        welcome,
        resolvedMatchId,
        earlyTurns,
        earlyInputDelay,
        earlyEvents,
      };
    }
    document.title = `Playtest: ${pt.id} · Faultline`;
    const ptCount = onlinePlayerCount ?? pt.players;
    const ptPlayers = buildTeamPlayers(ptCount, playerLeader);
    return {
      config: { ...baseConfig, width: pt.map.width, height: pt.map.height, players: ptPlayers, map: pt.map },
      mapId: pt.id,
      biome: "canyon",
      localPlayer,
      matchMode,
      isSpectator,
      relay,
      welcome,
      resolvedMatchId,
      earlyTurns,
      earlyInputDelay,
      earlyEvents,
    };
  }

  if (requestedMap !== "procedural") {
    const { loadStarterMap } = await import("./map-loader.ts");
    const loaded = await loadStarterMap(requestedMap);
    if (loaded) {
      if (!resolvedMatchId) document.title = `${loaded.name} · Faultline`;
      const mapCount = onlinePlayerCount ?? (wantsTeam4 ? Math.min(loaded.players, 4) : loaded.players);
      const mapPlayers = buildTeamPlayers(mapCount, playerLeader);
      return {
        config: {
          ...baseConfig,
          width: loaded.map.width,
          height: loaded.map.height,
          players: mapPlayers,
          map: loaded.map,
          biome: loaded.biome,
        },
        mapId: loaded.id,
        biome: loaded.biome,
        localPlayer,
        matchMode,
        isSpectator,
        relay,
        welcome,
        resolvedMatchId,
        earlyTurns,
        earlyInputDelay,
        earlyEvents,
      };
    }
  }

  return {
    config: baseConfig,
    mapId: "procedural",
    biome: "canyon",
    localPlayer,
    matchMode,
    isSpectator,
    relay,
    welcome,
    resolvedMatchId,
    earlyTurns,
    earlyInputDelay,
    earlyEvents,
  };
}

const resolved = await resolveBoot();
const totalPlayers = Array.isArray(resolved.config.players)
  ? resolved.config.players.length
  : (resolved.config.players ?? 2);
const aiPlayers =
  resolved.relay || resolved.replayTurns || aiBot === "none"
    ? undefined
    : Array.from({ length: Math.max(0, totalPlayers - 1) }, (_, idx) => ({
        slot: idx + 1,
        bot: aiBot,
        intervalTicks: 10,
      }));
const sim = new SimClient(resolved.config, resolved.localPlayer, {
  mode: resolved.relay ? "lockstep" : "local",
  inputDelayTicks: resolved.earlyInputDelay?.ticks ?? resolved.welcome?.inputDelayTicks,
  aiPlayers,
  benchScene: isBenchUnits300 ? "units300" : undefined,
  biome: resolved.biome,
  replayTurns: resolved.replayTurns,
});

if (resolved.relay) {
  for (const t of resolved.earlyTurns) sim.turn(t.tick, t.commands);
  resolved.earlyTurns.length = 0;
  resolved.relay.setHandlers({
    onTurn: (turn) => sim.turn(turn.tick, turn.commands),
    onInputDelay: (msg) => sim.setInputDelay(msg.ticks),
  });
  if (!resolved.isSpectator) {
    sim.onHash = (tick, hash) => resolved.relay?.sendHash(tick, hash);
  }
  sim.onHeartbeat = () => {
    resolved.relay?.sendHeartbeat();
  };
}

const worldReady = new Promise<WorldInfo>((resolve) => {
  sim.onReady = resolve;
});

async function run(): Promise<void> {
  const [{ startGame }, info] = await Promise.all([import("./game.ts"), worldReady]);
  if (resolved.replayDoc && timeParam) {
    const parsedTick = parseTimeParam(timeParam);
    if (parsedTick !== null && parsedTick > 0) {
      await sim.seekReplay(Math.min(parsedTick, resolved.replayDoc.ticks));
    }
  }
  if (resolved.relay && !sim.hasSnapshot) {
    boot.textContent = resolved.isSpectator
      ? "FAULTLINE · waiting for match state…"
      : "FAULTLINE · waiting for opponent to join…";
  }
  while (!sim.hasSnapshot) await new Promise((r) => setTimeout(r, 10));
  await startGame(canvas, hud, sim, info, resolved.localPlayer, {
    bootStartMs,
    biome: resolved.biome,
    mapId: resolved.mapId,
    leaderId: playerLeader,
    aiBot: resolved.relay || resolved.replayTurns ? "none" : aiBot,
    matchMode: resolved.matchMode,
    isSpectator: resolved.isSpectator,
    disastersMode,
    replayDoc: resolved.replayDoc,
    isBench: isBenchUnits300,
    relay: resolved.relay,
    welcome: resolved.welcome,
    apiUrl: apiUrlParam,
    matchId: resolved.resolvedMatchId,
    earlyRelayEvents: resolved.earlyEvents,
  });
  boot.hidden = true;
  canvas.focus();
}

run().catch((err: unknown) => {
  boot.textContent = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
