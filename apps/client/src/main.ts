/**
 * Boot shell. Deliberately tiny: paints immediately, resolves map/leader/AI/replay/online options,
 * starts the sim worker (map generation runs in parallel), then lazy-loads three.js + HUD.
 */

import type { BiomeId } from "@faultline/art-tokens";
import { CONTENT_VERSION } from "@faultline/content";
import { type MatchDescriptor, PROCEDURAL_MAP_ID, type WelcomeMessage } from "@faultline/protocol";
import { SIM_VERSION, type SimConfig } from "@faultline/sim";
import { pickLoreTip } from "./lore-tips.ts";
import type { OnlineSession } from "./net/online-session.ts";
import { createPlayerLabel } from "./net/player-name.ts";
import type { RelayClient } from "./net/relay-client.ts";
import { DEFAULT_API_URL, DEFAULT_RELAY_URL } from "./net/server-urls.ts";
import { parseTimeParam } from "./replay/client-replay.ts";
import type { ReplayMatch } from "./replay/flr.ts";
import { createSimWorker, SimClient, type WorldInfo } from "./sim-client.ts";
import { type LoadedMap, matchConfig, proposeDescriptor } from "./sim-config.ts";
import { joinStateText, showBootText } from "./ui/boot-screen.ts";
import type { CatchUpScreen } from "./ui/catch-up-screen.ts";
import type { MatchMode } from "./ui/match-hud.ts";
import { showStartCard, wantsStartCard } from "./ui/start-card.ts";

const DEFAULT_LOCAL_PLAYER = 0;
const SPECTATOR_PLAYER_ID = 0xfe;
const VALID_LEADERS = new Set(["terra", "rook", "kade", "sylva", "mara", "vex"]);
const VANGUARD_LEADERS = new Set(["terra", "rook", "kade"]);
const VANGUARD_ROSTER = ["terra", "rook", "kade"] as const;
const VERDANT_ROSTER = ["mara", "sylva", "vex"] as const;
/** A slow load holds `hello` back no longer than this; the relay gives up after 15 s. */
const HELLO_HOLD_MAX_MS = 5000;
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
const relayUrlParam = params.get("relay") ?? DEFAULT_RELAY_URL;
// Tickets never travel in URLs (ADR-0028); scrub one left by an old link.
if (params.has("token")) {
  const clean = new URL(location.href);
  clean.searchParams.delete("token");
  history.replaceState(history.state, "", clean);
}
const apiUrlParam = params.get("api") ?? DEFAULT_API_URL;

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

const fogMode = ["1", "true", "on"].includes((params.get("fog") ?? "").toLowerCase());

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
  fog: boolean;
  isSpectator: boolean;
  /** Player names by slot, when the lobby or queue gave them. */
  playerNames?: string[];
  /** Local mode: AI opponents, from the descriptor's bot slots. */
  aiPlayers?: { slot: number; bot: string; intervalTicks: number }[];
  /** Playing a recorded match. `id` is set when it came from the api. */
  replay?: ReplayMatch & { id?: string };
  /** The match setup, and the FMAP to store with it, for recording (ADR-0027). */
  descriptor: MatchDescriptor;
  embedMap?: Uint8Array;
  online?: {
    relay: RelayClient;
    session: OnlineSession;
    welcome: WelcomeMessage;
    matchId: string;
    worker: Worker;
    modules: Awaited<ReturnType<typeof loadOnlineModules>>;
    matchEndMessage: typeof import("./net/online-session.ts")["matchEndMessage"];
  };
}

/** Boots a recorded match. Throws, with a message for the player, rather than show anything else. */
async function replayBoot(bytes: Uint8Array, id?: string): Promise<ResolvedBoot> {
  const { loadReplayMatch } = await import("./replay/flr.ts");
  const match = await loadReplayMatch(bytes);
  const { descriptor } = match.replay;
  document.title = `Replay: ${match.mapName} · Faultline`;
  return {
    config: match.config,
    mapId: descriptor.map.id,
    biome: match.biome,
    localPlayer: DEFAULT_LOCAL_PLAYER,
    matchMode: descriptor.mode === "coop" ? "coop" : descriptor.slots.length > 2 ? "2v2" : "1v1",
    leaderId: descriptor.slots[DEFAULT_LOCAL_PLAYER].leader,
    disasters: descriptor.rules.disasters,
    fog: descriptor.rules.fog,
    isSpectator: false,
    descriptor,
    replay: { ...match, id },
  };
}

interface RequestedMap extends LoadedMap {
  biome: BiomeId;
  name: string;
  players: number;
  /** FMAP bytes of a map that does not ship with the game. */
  bytes?: Uint8Array;
}

/** A starter map, or the Map Builder's playtest map (local only). Null when it cannot be had. */
async function loadRequestedMap(id: string): Promise<RequestedMap | null> {
  if (id === "playtest") {
    const { readPlaytestMap } = await import("./playtest.ts");
    const pt = await readPlaytestMap();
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
    fog: fogMode,
    bot: online || aiBot === "none" ? undefined : aiBot,
  });
}

function fitMapToMode(mapId: string, mode: MatchMode): string {
  return (mode === "2v2" || mode === "coop") && TWO_PLAYER_MAPS.has(mapId) ? "snow-ridge" : mapId;
}

/** What an online match needs next to the relay: fetched before `hello`, see `RelayClient`'s `helloAfter`. */
function loadOnlineModules() {
  return Promise.all([import("./net/api-client.ts"), import("./ui/catch-up-screen.ts")]);
}

async function resolveOnline(matchParamOrJoined: {
  matchId: string;
  relayUrl: string;
  mapId: string;
  matchMode: MatchMode;
}): Promise<ResolvedBoot> {
  const { matchId, relayUrl } = matchParamOrJoined;
  const connectingText = `FAULTLINE · connecting to match ${matchId}…`;
  boot.textContent = connectingText;
  const [{ RelayClient: RelayClientCtor, loadActiveMatch }, { OnlineSession: Session, matchEndMessage }] =
    await Promise.all([import("./net/relay-client.ts"), import("./net/online-session.ts")]);

  // The stored session is only ever offered back to the relay it came from.
  const stored = loadActiveMatch();
  const saved = stored && stored.matchId === matchId && stored.relayUrl === relayUrl ? stored : null;
  const resume = !isSpectatorParam && saved !== null && saved.playerId >= 0;

  let proposal: MatchDescriptor | undefined;
  let proposedMap: RequestedMap | null = null;
  if (!resume && !isSpectatorParam) {
    // A match the API formed comes with its frozen descriptor; otherwise propose one (development relay).
    const wanted = saved?.descriptor?.map.id ?? fitMapToMode(matchParamOrJoined.mapId, matchParamOrJoined.matchMode);
    if (wanted !== PROCEDURAL_MAP_ID) {
      proposedMap = await loadRequestedMap(wanted);
      if (!proposedMap) throw new Error(`Could not load map "${wanted}".`);
    }
    proposal = saved?.descriptor ?? propose(matchId, matchParamOrJoined.matchMode, proposedMap, true);
  }

  // A stored spectate ticket may have expired (60 s): ask for a fresh one, and keep the old if the API says no.
  let ticket = saved?.token ?? "";
  let refreshTicket: (() => Promise<string>) | undefined;
  if (isSpectatorParam && ticket) {
    const { ApiClient } = await import("./net/api-client.ts");
    const api = new ApiClient({ baseUrl: apiUrlParam });
    ticket = (await api.spectateMatch(matchId).catch(() => null))?.ticket ?? ticket;
    refreshTicket = async () => (await api.spectateMatch(matchId)).ticket;
  }

  // Only a guess at the map until `welcome`: right after F5 (`?map=`), and when this client proposed the match.
  const guessed = proposedMap
    ? Promise.resolve(proposedMap)
    : loadRequestedMap(saved?.mapId ?? saved?.descriptor?.map.id ?? matchParamOrJoined.mapId).catch(() => null);
  let guess = null as RequestedMap | null;
  const loading = loadOnlineModules();
  const ready = Promise.all([loading, guessed.then((m) => (guess = m))]);
  // Not waited for: the game view can load while the sim rebuilds.
  import("./game.ts").catch(() => {}); // `run` imports it again, and reports a failure
  const worker = createSimWorker();

  const session = new Session();
  let welcomed: (w: WelcomeMessage) => void = () => {};
  let refused: (err: Error) => void = () => {};
  const welcomePromise = new Promise<WelcomeMessage>((resolve, reject) => {
    welcomed = resolve;
    refused = reject;
  });
  const handlers = session.handlers();
  let joined = false;
  const relay = new RelayClientCtor({
    relayUrl,
    matchId,
    token: ticket,
    refreshTicket,
    role: isSpectatorParam ? "spectator" : "player",
    simVersion: SIM_VERSION,
    contentVersion: CONTENT_VERSION,
    resume,
    resumeToken: resume ? saved?.resumeToken : undefined,
    playerId: resume ? saved?.playerId : undefined,
    descriptor: proposal,
    helloAfter: Promise.race([ready, new Promise((r) => setTimeout(r, HELLO_HOLD_MAX_MS))]),
    ...handlers,
    onWelcome: (w) => {
      // Takes a retry's text down again. Later reconnects are the catch-up screen's to show.
      if (!joined) boot.textContent = connectingText;
      joined = true;
      welcomed(w);
    },
    onReject: (msg, friendly) => {
      handlers.onReject?.(msg, friendly);
      refused(new Error(friendly));
    },
    onStateChange: (state) => {
      const text = joined || resume ? null : joinStateText(state);
      if (text !== null) showBootText(boot, text, location.href);
      if (state === "closed") refused(new Error("Could not reach the match server."));
    },
  });
  window.addEventListener("online", () => relay.networkBackOnline());
  relay.connect();
  const welcome = await welcomePromise.catch((err: unknown) => {
    worker.terminate();
    throw err;
  });

  const descriptor = welcome.descriptor;
  let map: RequestedMap | null = null;
  try {
    if (descriptor.map.id !== PROCEDURAL_MAP_ID) {
      // Online play takes starter maps only, and never substitutes another. No `await` when the guess was right:
      // the turns are queuing up behind `welcome`, and each one would be waited for.
      map = guess?.id === descriptor.map.id ? guess : await loadRequestedMap(descriptor.map.id);
    }
    const modules = await loading;
    const config = matchConfig(descriptor, map);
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
      fog: descriptor.rules.fog,
      isSpectator,
      playerNames: saved?.names,
      descriptor,
      online: { relay, session, welcome, matchId, worker, modules, matchEndMessage },
    };
  } catch (err) {
    relay.close();
    worker.terminate();
    throw err;
  }
}

async function resolveBoot(): Promise<ResolvedBoot> {
  if (replayIdParam) {
    const { ApiClient } = await import("./net/api-client.ts");
    const api = new ApiClient({ baseUrl: apiUrlParam });
    return replayBoot(await api.getReplay(replayIdParam), replayIdParam);
  }

  if (isReplayMode) {
    const { readPendingReplay } = await import("./replay/flr.ts");
    const bytes = readPendingReplay();
    if (!bytes) throw new Error("There is no replay to play. Open one from your history or load a file.");
    return replayBoot(bytes);
  }

  if (matchParam) {
    return resolveOnline({
      matchId: matchParam,
      relayUrl: relayUrlParam,
      mapId: initialRequestedMap,
      matchMode: initialMode,
    });
  }
  // Local play: the same descriptor path as online, but a map that fails to load becomes a procedural one.
  const wanted = fitMapToMode(initialRequestedMap, initialMode);
  const map = wanted === PROCEDURAL_MAP_ID ? null : await loadRequestedMap(wanted);
  if (!map && wanted !== PROCEDURAL_MAP_ID) console.warn(`?map=${wanted} unavailable; using a procedural map`);
  if (map) document.title = wanted === "playtest" ? map.name : `${map.name} · Faultline`;
  const descriptor = propose("local", initialMode, map, false);
  return {
    config: matchConfig(descriptor, map),
    mapId: map?.id ?? PROCEDURAL_MAP_ID,
    biome: map?.biome ?? "canyon",
    localPlayer: DEFAULT_LOCAL_PLAYER,
    matchMode: initialMode,
    leaderId: playerLeader,
    disasters: disastersMode,
    fog: descriptor.rules.fog,
    isSpectator: isSpectatorParam,
    descriptor,
    embedMap: map?.bytes,
    aiPlayers: descriptor.slots.flatMap((s) =>
      s.bot === undefined ? [] : [{ slot: s.slot, bot: s.bot, intervalTicks: 10 }],
    ),
  };
}

/** Set for online matches: covers the game while the sim catches up. */
let catchUpScreen: CatchUpScreen | undefined;

function fail(err: unknown): void {
  catchUpScreen?.dispose();
  boot.hidden = false;
  const wayBack = isReplayMode || replayIdParam || matchParam;
  showBootText(
    boot,
    `Failed to start: ${err instanceof Error ? err.message : String(err)}`,
    wayBack ? location.href : undefined,
  );
  console.error(err);
}

const resolved = await resolveBoot().catch((err: unknown) => {
  fail(err);
  throw err;
});
const online = resolved.online;
// Nothing may be awaited between creating the sim and attaching the session.
const onlineApi = online && new online.modules[0].ApiClient({ baseUrl: apiUrlParam });
const sim = new SimClient(resolved.config, resolved.localPlayer, {
  mode: online ? "lockstep" : "local",
  inputDelayTicks: online?.welcome.inputDelayTicks,
  aiPlayers: resolved.aiPlayers,
  benchScene: isBenchUnits300 ? "units300" : undefined,
  biome: resolved.biome,
  replayTurns: resolved.replay?.replay.turns,
  replayCheckpoints: resolved.replay?.checkpoints,
  replayEndTick: resolved.replay?.replay.endTick,
  viewAll: resolved.isSpectator || resolved.replay !== undefined,
  worker: online?.worker,
});

// Listening before `attach`, which starts a resume's rebuild.
if (online) {
  const [, { CatchUpScreen, createCatchUpView, leaveMatchUrl }] = online.modules;
  const leave = () => {
    online.relay.close(true);
    location.href = leaveMatchUrl(location.href);
  };
  const screen = new CatchUpScreen({
    tracker: sim.catchUp,
    view: createCatchUpView({ leave, reload: () => location.reload() }),
    status: () => {
      const { rejectText, matchEnd } = online.session;
      return {
        connection: online.relay.state,
        endText: rejectText ?? (matchEnd ? online.matchEndMessage(matchEnd) : null),
      };
    },
  });
  catchUpScreen = screen;
  sim.catchUp.onChange = () => screen.update();
  sim.onError = (message, fatal) => {
    if (fatal) online.relay.reportFailure();
    else screen.fail(message);
  };
  online.relay.setHandlers({ onGaveUp: () => screen.giveUp() });
  if (online.relay.gaveUp) screen.giveUp();
}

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

/** The one opponent's name when the lobby or queue gave it. */
function awaitedPlayer({ playerNames, localPlayer, descriptor }: ResolvedBoot): string {
  const others = descriptor.slots.filter((s) => s.slot !== localPlayer);
  return others.length === 1 && playerNames?.[others[0].slot]
    ? createPlayerLabel(playerNames, descriptor.slots)(others[0].slot)
    : "opponent";
}

async function run(): Promise<void> {
  const [{ startGame }, info] = await Promise.all([import("./game.ts"), worldReady]);
  const checkReplay = async (): Promise<void> => {
    if (!sim.replayMismatch) return;
    const { mismatchMessage } = await import("./replay/flr.ts");
    throw new Error(mismatchMessage(sim.replayMismatch));
  };
  // A wrong tick-0 hash is reported before `ready`: nothing of it gets shown.
  await checkReplay();
  if (resolved.replay && timeParam) {
    const parsedTick = parseTimeParam(timeParam);
    if (parsedTick !== null && parsedTick > 0) {
      await sim.seekReplay(Math.min(parsedTick, resolved.replay.replay.endTick));
    }
  }
  if (online && !sim.hasSnapshot) {
    boot.textContent = resolved.isSpectator
      ? "FAULTLINE · waiting for match state…"
      : `FAULTLINE · waiting for ${awaitedPlayer(resolved)} to join…`;
  }
  while (!sim.hasSnapshot) {
    await checkReplay();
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
    aiBot: online || resolved.replay ? "none" : aiBot,
    matchMode: resolved.matchMode,
    isSpectator: resolved.isSpectator,
    disastersMode: resolved.disasters,
    fog: resolved.fog,
    replay: resolved.replay,
    descriptor: resolved.descriptor,
    playerNames: resolved.playerNames,
    embedMap: resolved.embedMap,
    isBench: isBenchUnits300,
    relay: online?.relay,
    session: online?.session,
    apiUrl: apiUrlParam,
    joinCode: online || resolved.replay ? undefined : (joinParam ?? undefined),
    onFirstFrame: () => {
      boot.hidden = true;
      // Not from a field the player is to type in (an invite's name).
      if (!(document.activeElement instanceof HTMLInputElement)) canvas.focus();
      if (wantsStartCard(params)) offerStart(resolved);
    },
  });
}

/** A bare visit: hold the match until the player has read what they are doing and pressed Play. */
function offerStart({ descriptor, leaderId, mapId }: ResolvedBoot): void {
  sim.setRunning(false);
  showStartCard({
    mapName: mapId.replace(/(^|-)(\w)/g, (_, dash, c) => `${dash ? " " : ""}${c.toUpperCase()}`),
    leaderId,
    enemyLeaderId: descriptor.slots.find((s) => s.team !== descriptor.slots[0].team)?.leader ?? "mara",
    onPlay: () => {
      sim.setRunning(true);
      canvas.focus();
    },
  });
}

run().catch(fail);
