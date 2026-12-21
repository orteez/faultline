/**
 * Boot shell. Deliberately tiny: paints immediately, resolves map/leader/AI/replay/online options,
 * starts the sim worker (map generation runs in parallel), then lazy-loads three.js + HUD.
 */
import type { BiomeId } from "@faultline/art-tokens";
import { CONTENT_VERSION } from "@faultline/content";
import type { MatchDescriptor, WelcomeMessage } from "@faultline/protocol";
import { type RecordedTurn, SIM_VERSION, type SimConfig } from "@faultline/sim";
import { pickLoreTip } from "./lore-tips.ts";
import type { OnlineSession } from "./net/online-session.ts";
import type { RelayClient } from "./net/relay-client.ts";
import { type ClientReplayDoc, parseTimeParam } from "./replay/client-replay.ts";
import { SimClient, type WorldInfo } from "./sim-client.ts";
import { type DescriptorMap, PROCEDURAL_MAP_ID, proposeDescriptor, simConfigFromDescriptor } from "./sim-config.ts";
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
// Tickets never travel in URLs (ADR-0028); scrub one left by an old link.
if (params.has("token")) {
  const clean = new URL(location.href);
  clean.searchParams.delete("token");
  history.replaceState(history.state, "", clean);
}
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

interface ResolvedBoot {
  config: SimConfig;
  mapId: string;
  biome: BiomeId;
  localPlayer: number;
  matchMode: MatchMode;
  leaderId: string;
  disasters: "off" | "light" | "chaos";
  isSpectator: boolean;
  /** Local mode: AI opponents, from the descriptor's bot slots. */
  aiPlayers?: { slot: number; bot: string; intervalTicks: number }[];
  replayDoc?: ClientReplayDoc;
  replayTurns?: RecordedTurn[];
  online?: { relay: RelayClient; session: OnlineSession; welcome: WelcomeMessage; matchId: string };
}

function replayBoot(doc: ClientReplayDoc): ResolvedBoot {
  document.title = `Replay: ${doc.name} · Faultline`;
  return {
    // Replays carry their own config until the canonical container lands (ADR-0027).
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
    leaderId: playerLeader,
    disasters: disastersMode,
    isSpectator: false,
    replayDoc: doc,
    replayTurns: doc.commands,
  };
}

interface RequestedMap extends DescriptorMap {
  biome: BiomeId;
  name: string;
  players: number;
}

/** A starter map, or the Map Builder's playtest map (local only). Null when it cannot be had. */
async function loadRequestedMap(id: string): Promise<RequestedMap | null> {
  if (id === "playtest") {
    const { readPlaytestMap } = await import("./playtest.ts");
    const pt = await readPlaytestMap();
    // No art biome: playtest matches keep every disaster available.
    return pt ? { ...pt, name: `Playtest: ${pt.id}`, biome: "canyon" } : null;
  }
  const { loadStarterMap } = await import("./map-loader.ts");
  return loadStarterMap(id);
}

/** The descriptor this client would choose: local play, or `hello.descriptor` for a dev relay. */
function propose(matchId: string, mode: MatchMode, map: RequestedMap | null, online: boolean): MatchDescriptor {
  const team4 = mode === "2v2" || mode === "coop";
  const count = online || !map ? (team4 ? 4 : 2) : team4 ? Math.min(map.players, 4) : map.players;
  return proposeDescriptor({
    matchId,
    seed: resolvedSeed,
    map: map ? { id: map.id, hash: map.hash } : { id: PROCEDURAL_MAP_ID, hash: 0 },
    slots: buildTeamPlayers(count, playerLeader),
    coop: mode === "coop",
    disasters: disastersMode,
    bot: online || aiBot === "none" ? undefined : aiBot,
  });
}

/** The config for `descriptor`, with the map as the simulation must see it. */
function configFor(descriptor: MatchDescriptor, map: RequestedMap | null): SimConfig {
  const playtest = map?.name.startsWith("Playtest:");
  return simConfigFromDescriptor(descriptor, map && { ...map, biome: playtest ? undefined : map.biome });
}

function fitMapToMode(mapId: string, mode: MatchMode): string {
  return (mode === "2v2" || mode === "coop") && TWO_PLAYER_MAPS.has(mapId) ? "snow-ridge" : mapId;
}

async function resolveOnline(matchParamOrJoined: {
  matchId: string;
  relayUrl: string;
  mapId: string;
  matchMode: MatchMode;
}): Promise<ResolvedBoot> {
  const { matchId, relayUrl } = matchParamOrJoined;
  boot.textContent = `FAULTLINE · connecting to match ${matchId}…`;
  const [{ RelayClient: RelayClientCtor, loadActiveMatch }, { OnlineSession: Session }] = await Promise.all([
    import("./net/relay-client.ts"),
    import("./net/online-session.ts"),
  ]);

  // The stored session is only ever offered back to the relay it came from.
  const stored = loadActiveMatch();
  const saved = stored && stored.matchId === matchId && stored.relayUrl === relayUrl ? stored : null;
  const resume = !isSpectatorParam && saved !== null && saved.playerId >= 0;

  let proposal: MatchDescriptor | undefined;
  let proposedMap: RequestedMap | null = null;
  if (!resume && !isSpectatorParam) {
    const wanted = fitMapToMode(matchParamOrJoined.mapId, matchParamOrJoined.matchMode);
    if (wanted !== PROCEDURAL_MAP_ID) {
      proposedMap = await loadRequestedMap(wanted);
      if (!proposedMap) throw new Error(`Could not load map "${wanted}".`);
    }
    proposal = propose(matchId, matchParamOrJoined.matchMode, proposedMap, true);
  }

  const session = new Session();
  let welcomed: (w: WelcomeMessage) => void = () => {};
  let refused: (err: Error) => void = () => {};
  const welcomePromise = new Promise<WelcomeMessage>((resolve, reject) => {
    welcomed = resolve;
    refused = reject;
  });
  const handlers = session.handlers();
  const relay = new RelayClientCtor({
    relayUrl,
    matchId,
    token: saved?.token ?? "",
    role: isSpectatorParam ? "spectator" : "player",
    simVersion: SIM_VERSION,
    contentVersion: CONTENT_VERSION,
    resume,
    resumeToken: resume ? saved?.resumeToken : undefined,
    playerId: resume ? saved?.playerId : undefined,
    descriptor: proposal,
    ...handlers,
    onWelcome: (w) => welcomed(w),
    onReject: (msg, friendly) => {
      handlers.onReject?.(msg, friendly);
      refused(new Error(friendly));
    },
    onStateChange: (state) => {
      if (state === "closed") refused(new Error("Could not reach the match server."));
    },
  });
  relay.connect();
  const welcome = await welcomePromise;

  const descriptor = welcome.descriptor;
  let map: RequestedMap | null = null;
  try {
    if (descriptor.map.id !== PROCEDURAL_MAP_ID) {
      // Online play takes starter maps only, and never substitutes another.
      map = proposedMap?.id === descriptor.map.id ? proposedMap : await loadRequestedMap(descriptor.map.id);
    }
    const config = configFor(descriptor, map);
    const isSpectator = isSpectatorParam || welcome.playerId === SPECTATOR_PLAYER_ID;
    const localPlayer = isSpectator ? DEFAULT_LOCAL_PLAYER : welcome.playerId;
    document.title = isSpectator ? `Spectating ${matchId} · Faultline` : `Match ${matchId} · Faultline`;
    return {
      config,
      mapId: descriptor.map.id,
      biome: map?.biome ?? "canyon",
      localPlayer,
      matchMode: descriptor.mode === "coop" ? "coop" : descriptor.slots.length > 2 ? "2v2" : "1v1",
      leaderId: descriptor.slots[localPlayer]?.leader ?? playerLeader,
      disasters: descriptor.rules.disasters,
      isSpectator,
      online: { relay, session, welcome, matchId },
    };
  } catch (err) {
    relay.close();
    throw err;
  }
}

async function joinLobby(code: string): Promise<{ matchId: string; relayUrl: string; mapId: string; mode: MatchMode }> {
  boot.textContent = `FAULTLINE · joining lobby ${code}…`;
  const [{ ApiClient, apiErrorMessage }, { saveActiveMatch }] = await Promise.all([
    import("./net/api-client.ts"),
    import("./net/relay-client.ts"),
  ]);
  const api = new ApiClient({ baseUrl: apiUrlParam });
  let joined: Awaited<ReturnType<typeof api.joinMatch>>;
  try {
    await api.ensureGuest();
    joined = await api.joinMatch(code, { simVersion: SIM_VERSION, contentVersion: CONTENT_VERSION });
  } catch (err) {
    throw new Error(apiErrorMessage(err, "join"));
  }
  const mode: MatchMode = joined.maxPlayers === 4 || joined.mode === "2v2" ? "2v2" : initialMode;
  const mapId = params.get("map") ?? joined.mapId ?? initialRequestedMap;
  saveActiveMatch({
    matchId: joined.matchId,
    relayUrl: joined.relayUrl,
    token: joined.ticket,
    playerId: -1,
    simVersion: SIM_VERSION,
    contentVersion: CONTENT_VERSION,
    resumeToken: "",
  });
  // Point the URL at the match, so that F5 resumes it instead of joining the lobby again.
  const url = new URL(location.href);
  url.searchParams.delete("join");
  url.searchParams.set("match", joined.matchId);
  url.searchParams.set("relay", joined.relayUrl);
  url.searchParams.set("map", mapId);
  url.searchParams.set("mode", mode);
  history.replaceState(history.state, "", url);
  return { matchId: joined.matchId, relayUrl: joined.relayUrl, mapId, mode };
}

async function resolveBoot(): Promise<ResolvedBoot> {
  if (replayIdParam) {
    const [{ ApiClient }, { parseClientReplay }] = await Promise.all([
      import("./net/api-client.ts"),
      import("./replay/client-replay.ts"),
    ]);
    try {
      const api = new ApiClient({ baseUrl: apiUrlParam });
      const bytes = await api.getReplay(replayIdParam);
      return replayBoot(parseClientReplay(new TextDecoder().decode(bytes)));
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
        return replayBoot(parseClientReplay(raw));
      } catch (err) {
        console.warn("?replay=1 failed to parse pending replay; starting normal match", err);
      }
    }
  }

  if (matchParam) {
    return resolveOnline({
      matchId: matchParam,
      relayUrl: relayUrlParam,
      mapId: initialRequestedMap,
      matchMode: initialMode,
    });
  }
  if (joinParam) {
    const joined = await joinLobby(joinParam);
    return resolveOnline({ ...joined, matchMode: joined.mode });
  }

  // Local play: the same descriptor path as online, but a map that fails to load becomes a procedural one.
  const wanted = fitMapToMode(initialRequestedMap, initialMode);
  const map = wanted === PROCEDURAL_MAP_ID ? null : await loadRequestedMap(wanted);
  if (!map && wanted !== PROCEDURAL_MAP_ID) console.warn(`?map=${wanted} unavailable; using a procedural map`);
  if (map) document.title = wanted === "playtest" ? map.name : `${map.name} · Faultline`;
  const descriptor = propose("local", initialMode, map, false);
  return {
    config: configFor(descriptor, map),
    mapId: map?.id ?? PROCEDURAL_MAP_ID,
    biome: map?.biome ?? "canyon",
    localPlayer: DEFAULT_LOCAL_PLAYER,
    matchMode: initialMode,
    leaderId: playerLeader,
    disasters: disastersMode,
    isSpectator: isSpectatorParam,
    aiPlayers: descriptor.slots.flatMap((s) =>
      s.bot === undefined ? [] : [{ slot: s.slot, bot: s.bot, intervalTicks: 10 }],
    ),
  };
}

function fail(err: unknown): void {
  boot.hidden = false;
  boot.textContent = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
}

const resolved = await resolveBoot().catch((err: unknown) => {
  fail(err);
  throw err;
});
const online = resolved.online;
// Loaded before the worker starts: nothing may be awaited between creating the sim and attaching the session.
const onlineApi = online ? new (await import("./net/api-client.ts")).ApiClient({ baseUrl: apiUrlParam }) : undefined;
const sim = new SimClient(resolved.config, resolved.localPlayer, {
  mode: online ? "lockstep" : "local",
  inputDelayTicks: online?.welcome.inputDelayTicks,
  aiPlayers: resolved.aiPlayers,
  benchScene: isBenchUnits300 ? "units300" : undefined,
  biome: resolved.biome,
  replayTurns: resolved.replayTurns,
});

if (online && onlineApi) {
  online.session.attach(sim, online.relay, {
    localPlayer: resolved.localPlayer,
    isSpectator: resolved.isSpectator,
    matchId: online.matchId,
    simVersion: SIM_VERSION,
    contentVersion: CONTENT_VERSION,
    seed: online.welcome.descriptor.seed,
    api: onlineApi,
  });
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
  if (online && !sim.hasSnapshot) {
    boot.textContent = resolved.isSpectator
      ? "FAULTLINE · waiting for match state…"
      : "FAULTLINE · waiting for opponent to join…";
  }
  while (!sim.hasSnapshot) {
    // The relay can still refuse the setup, or give up on the match, before the first tick.
    if (online?.session.rejectText) throw new Error(online.session.rejectText);
    if (online?.session.matchEnd) {
      const { matchEndMessage } = await import("./net/online-session.ts");
      throw new Error(matchEndMessage(online.session.matchEnd));
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  await startGame(canvas, hud, sim, info, resolved.localPlayer, {
    bootStartMs,
    biome: resolved.biome,
    mapId: resolved.mapId,
    leaderId: resolved.leaderId,
    aiBot: online || resolved.replayTurns ? "none" : aiBot,
    matchMode: resolved.matchMode,
    isSpectator: resolved.isSpectator,
    disastersMode: resolved.disasters,
    replayDoc: resolved.replayDoc,
    isBench: isBenchUnits300,
    relay: online?.relay,
    session: online?.session,
    apiUrl: apiUrlParam,
  });
  boot.hidden = true;
  canvas.focus();
}

run().catch(fail);
