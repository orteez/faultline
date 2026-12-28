/**
 * Lazy-loaded game view (three.js). Kept out of the boot chunk so the shell paints
 * and the sim worker starts generating the map while three downloads.
 */

import type { BiomeId } from "@faultline/art-tokens";
import { CommandKind, type MatchDescriptor } from "@faultline/protocol";
import {
  CHUNK,
  EntityType,
  FLAG_ATTACK_MOVE,
  NEUTRAL_PLAYER,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapField,
  TerrainType,
} from "@faultline/sim";
import { PerspectiveCamera, Raycaster, Scene, Vector2, WebGPURenderer } from "three/webgpu";
import { GameSfx } from "./audio/game-sfx.ts";
import { RtsCamera } from "./camera.ts";
import { InputController } from "./input/controller.ts";
import { loadKeybinds, saveKeybinds } from "./input/keybinds.ts";
import { SmartOrder } from "./input/orders.ts";
import { TerraformPreviewer } from "./input/terraform-preview.ts";
import { menuPause } from "./menu-pause.ts";
import {
  ApiClient,
  type CommandGate,
  CommandNotice,
  canCommand,
  clearActiveMatch,
  type Grant,
  LobbyController,
  loadActiveMatch,
  matchEndMessage,
  type OnlineSession,
  QueueController,
  type RelayClient,
  saveActiveMatch,
} from "./net/index.ts";
import { createPlayerLabel, lobbySlotNames, queueSlotNames } from "./net/player-name.ts";
import { DEFAULT_API_URL, DEFAULT_RELAY_URL } from "./net/server-urls.ts";
import { FrameClock } from "./perf/frame-clock.ts";
import { FrameStats } from "./perf/frame-stats.ts";
import { PerfHud } from "./perf/perf-hud.ts";
import { CombatFx } from "./render/combat-fx.ts";
import { CombatVfx, impactLift } from "./render/combat-vfx.ts";
import { DisasterOverlay } from "./render/disaster-overlay.ts";
import { attenuateDisasterRumble, DisasterVfx } from "./render/disaster-vfx.ts";
import { DisasterTracker } from "./render/disaster-zone.ts";
import { HealthBars } from "./render/health-bars.ts";
import { EntityInterpolator, SnapshotHistory, TickClock } from "./render/interpolation.ts";
import { gpuInfo, SceneLighting } from "./render/lighting.ts";
import { ModelLibrary } from "./render/model-library.ts";
import { loadModel } from "./render/model-loader.ts";
import {
  type CastPowerIntent,
  isInstantPowerTargeting,
  leaderPreviewColors,
  PowerAimController,
  PowerPreviewRenderer,
  resolveInstantCastCell,
  resolveLeaderPower,
} from "./render/power-preview.ts";
import { PowerVfx } from "./render/power-vfx.ts";
import { projectileFor } from "./render/projectiles.ts";
import {
  applyQuality,
  type Drawn,
  Quality,
  type QualityTarget,
  qualityFromUrl,
  watchPixelRatio,
} from "./render/quality.ts";
import { type ImpactEvent, type ShotEvent, ShotFeed } from "./render/shot-feed.ts";
import { TerraformGhost } from "./render/terraform-ghost.ts";
import { TerraformJuice } from "./render/terraform-juice.ts";
import { TerrainRenderer } from "./render/terrain-renderer.ts";
import { UnitsRenderer } from "./render/units-renderer.ts";
import { downloadFile, ReplayBar, showReplayNotice } from "./replay/client-replay.ts";
import {
  buildReplay,
  encodeReplayFile,
  loadReplayMatch,
  mismatchMessage,
  REPLAY_CONTENT_TYPE,
  type ReplayMatch,
  relayEndResult,
  storePendingReplay,
} from "./replay/flr.ts";
import { ReplayStore } from "./replay/replay-store.ts";
import type { SimClient, WorldInfo } from "./sim-client.ts";
import { TelemetryLogger } from "./telemetry/telemetry.ts";
import { CELL_SIZE, LEVEL_HEIGHT, makeTerrainPalette, type TerrainView } from "./terrain-mesh.ts";
import { BountyPopups } from "./ui/bounty-popups.ts";
import { CoverHint, selectionStatuses } from "./ui/cover-hint.ts";
import { DisasterBanner } from "./ui/disaster-banner.ts";
import { MatchFeedback } from "./ui/match-feedback.ts";
import { MatchHud, type MatchMode } from "./ui/match-hud.ts";
import { Minimap } from "./ui/minimap.ts";
import { MultiplayerPanel } from "./ui/multiplayer-panel.ts";
import { PlaytestBadge, resolveBuildMeta } from "./ui/playtest-badge.ts";
import { filterSelectionByGroup, SelectionBar } from "./ui/selection-bar.ts";
import { loadClientSettings, SettingsPanel, saveClientSettings } from "./ui/settings-panel.ts";
import { TakeoverNotice } from "./ui/takeover-notice.ts";
import { TutorialGuide } from "./ui/tutorial.ts";

const BRUSH_RADIUS = 1;

const SHIPPED_ONLINE_MAPS = new Set(["sunlit-canyon", "crystal-marsh", "snow-ridge", "overgrown-city"]);

export interface StartGameOptions {
  bootStartMs?: number;
  biome?: BiomeId;
  mapId?: string;
  leaderId?: string;
  aiBot?: string;
  matchMode?: MatchMode;
  isSpectator?: boolean;
  disastersMode?: "off" | "light" | "chaos";
  /** This match has fog of war: the setup dialog and the lobby start from it. */
  fog?: boolean;
  /** Playing a recorded match. `id` is set when it came from the api. */
  replay?: ReplayMatch & { id?: string };
  /** The match setup; needed to record it. */
  descriptor?: MatchDescriptor;
  /** Player names by slot, for an online match that has them. */
  playerNames?: string[];
  /** FMAP bytes to store with recordings of a map that does not ship with the game. */
  embedMap?: Uint8Array;
  isBench?: boolean;
  relay?: RelayClient;
  /** Set with `relay`: owns the relay ↔ sim traffic for the online match. */
  session?: OnlineSession;
  apiUrl?: string;
  /** `?join=CODE`: open the lobby panel, and join or invite the player to. */
  joinCode?: string;
  /** The world has been drawn for the first time. */
  onFirstFrame?: () => void;
}

/** How many of the latest intervals Auto judges by. */
const AUTO_WINDOW_FRAMES = 120;

export interface GameHandle {
  backend: string;
  dispose?: () => void;
}

async function createRenderer(canvas: HTMLCanvasElement): Promise<{ renderer: WebGPURenderer; backend: string }> {
  const params = new URLSearchParams(location.search);
  const wantWebGL = params.has("webgl") || !("gpu" in navigator);
  const make = async (forceWebGL: boolean) => {
    const r = new WebGPURenderer({
      canvas,
      antialias: true,
      forceWebGL,
      powerPreference: "high-performance",
      // The combat smoke uses it to stay one layer deep.
      stencil: true,
    });
    await r.init();
    return r;
  };
  let renderer: WebGPURenderer;
  try {
    renderer = await make(wantWebGL);
  } catch (err) {
    console.warn("WebGPU init failed, falling back to WebGL2", err);
    renderer = await make(true);
  }
  const isWebGPU = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true;
  return { renderer, backend: isWebGPU ? "WebGPU" : "WebGL2" };
}

/** sessionStorage, or null where the browser refuses it. */
function tabStorage(): Storage | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

export async function startGame(
  canvas: HTMLCanvasElement,
  hud: HTMLElement,
  sim: SimClient,
  info: WorldInfo,
  localPlayer: number,
  opts: StartGameOptions = {},
): Promise<GameHandle> {
  const params = new URLSearchParams(location.search);
  const bootStartMs = opts.bootStartMs ?? performance.now();
  const biomeId: BiomeId = opts.biome ?? "canyon";
  const mapId = opts.mapId ?? "sunlit-canyon";
  const leaderId = opts.leaderId ?? "terra";
  const aiBot = opts.aiBot ?? "normal";
  const matchMode: MatchMode = opts.matchMode ?? "1v1";
  const isSpectator = opts.isSpectator === true;
  const disastersMode = opts.disastersMode ?? "light";
  const fogRule = opts.fog === true;
  const relay = opts.relay;
  const session = opts.session;
  const apiClient = new ApiClient({ baseUrl: opts.apiUrl ?? DEFAULT_API_URL });
  const isReplay = Boolean(opts.replay);
  const isBench = opts.isBench === true;
  const playerTeams = new Uint8Array(8);
  for (let i = 0; i < playerTeams.length; i++) playerTeams[i] = i;
  const syncPlayerTeams = (state: typeof sim.matchState): void => {
    if (!state) return;
    for (const p of state.players) {
      if (p.slot >= 0 && p.slot < playerTeams.length) playerTeams[p.slot] = p.team;
    }
  };
  syncPlayerTeams(sim.matchState);

  const aiHoldsOurSlot = () => sim.matchState?.players.find((p) => p.slot === localPlayer)?.aiControlled === true;
  const gate = (): CommandGate => ({
    spectator: isSpectator,
    connection: relay?.state ?? "idle",
    resuming: relay?.resuming ?? false,
    level: !sim.catchUp.active && (sim.cur[0] ?? 0) >= (session?.resumeTarget ?? 0),
    aiHeld: aiHoldsOurSlot(),
    ended: Boolean(session?.matchEnd || sim.matchState?.outcome),
  });
  /** Orders given while this is false are dropped, not queued (ADR-0036 §5). A local game takes them all. */
  const commandable = () => !relay || canCommand(gate());
  const commandNotice = new CommandNotice();

  // Spectators are strictly read-only; active lockstep players route commands through the relay.
  if (isSpectator) {
    sim.send = () => {};
  } else if (relay) {
    sim.send = (cmds) => {
      if (!commandable()) return;
      const targetTick = (sim.cur[0] ?? 0) + sim.inputDelayTicks;
      relay.submit(targetTick, cmds);
    };
  }

  const showDebugHud = params.has("debug") || params.has("perf");
  hud.style.display = showDebugHud ? "block" : "none";

  let settings = loadClientSettings();
  let keybinds = loadKeybinds();

  const { renderer, backend } = await createRenderer(canvas);
  // `?quality=` holds for this page load and is not saved; a change in the settings ends it.
  let urlQuality = qualityFromUrl(params);
  const gpu = gpuInfo(renderer);
  const quality = new Quality(gpu, urlQuality ?? settings.quality, settings.shadows);
  let screenRatio = window.devicePixelRatio;
  watchPixelRatio(window, (ratio) => {
    screenRatio = ratio;
  });
  let drawn: Drawn = quality.drawn(screenRatio);
  renderer.setPixelRatio(drawn.ratio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  const worldW = info.width * CELL_SIZE;
  const worldH = info.height * CELL_SIZE;

  const scene = new Scene();
  const lighting = new SceneLighting(scene, renderer, biomeId, worldW, worldH, drawn.shadows);

  const camera = new PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.5, 2000);
  const rts = new RtsCamera(camera, canvas, worldW, worldH);
  if (settings.reducedMotion) rts.updateSettings({ reducedMotion: true });
  const startHub = findHub(sim, localPlayer) ?? findHub(sim, 0);
  if (startHub) {
    rts.targetX = startHub[0];
    rts.targetZ = startHub[1];
  }

  // ---------------------------------------------------------------- audio, perf & telemetry
  const gameSfx = new GameSfx();
  gameSfx.setLevels({
    masterVolume: settings.masterVolume,
    sfxVolume: settings.sfxVolume,
    ambientVolume: settings.ambientVolume,
    muted: settings.muted,
  });
  gameSfx.attach(document);

  const perf = new FrameStats(300);
  perf.backend = backend;
  perf.tier = drawn.tier;
  perf.transport = sim.transport;
  const telemetry = new TelemetryLogger({ contentVersion: info.contentVersion, tier: perf.tier });
  const readyMs = Math.max(0, performance.now() - bootStartMs);
  telemetry.recordLoad(Math.min(readyMs, 1000), readyMs, backend, sim.transport);
  telemetry.recordMatchStart(isReplay ? "replay" : aiBot === "none" ? "sandbox" : "skirmish", mapId, 2);

  // ---------------------------------------------------------------- tutorial (hidden in replay/bench)
  const tutorial = new TutorialGuide({
    enabled: settings.tutorialEnabled && !isReplay && !isBench,
  });

  const perfHud = new PerfHud({
    stats: perf,
    initialVisible: params.has("perf"),
    getReducedMotion: () => rts.settings.reducedMotion,
    setReducedMotion: (enabled) => {
      rts.updateSettings({ reducedMotion: enabled });
      settings = { ...settings, reducedMotion: enabled };
      saveClientSettings(settings);
      telemetry.recordSetting("reducedMotion", enabled);
    },
    exportTelemetryJson: () => telemetry.exportJson(sim.cur[0] ?? 0, true) ?? "{}",
    quality: () => ({ drawn, gpu: gpu.name }),
  });

  // ---------------------------------------------------------------- terrain + units + readability VFX
  const view: TerrainView = {
    width: info.width,
    height: info.height,
    heights: sim.heights,
    baseHeights: sim.baseHeights,
    terrain: sim.terrain,
    flags: sim.flags,
  };
  const terrainPalette = makeTerrainPalette(biomeId);
  // Fog of war (ADR-0033): everything drawn, heard or picked goes through `sim.fog`.
  const fog = sim.fog;
  const shownBuffer = new Int32Array(SNAPSHOT_INTS);
  const previewBuffer = new Int32Array(SNAPSHOT_INTS);
  let fogShown = -1;
  const terrain = new TerrainRenderer(scene, view, {
    chunk: CHUNK,
    chunksX: info.chunksX,
    chunksY: info.chunksY,
    palette: terrainPalette,
    light: lighting.light,
  });
  const chunkMeshes = terrain.meshes;
  const previewer = new TerraformPreviewer({
    width: info.width,
    height: info.height,
    heights: sim.heights,
    baseHeights: sim.baseHeights,
    terrain: sim.terrain,
    flags: sim.flags,
    anchor: sim.anchor,
    dozerCost: info.dozerCost,
  });
  const models = new ModelLibrary(scene, {
    load: loadModel,
    light: lighting.light,
    compile: (mesh) => renderer.compileAsync(mesh, camera, scene),
  });
  const units = new UnitsRenderer(scene, settings.teamPalette, lighting.light, {
    library: models,
    factionOf: (player) => sim.matchState?.players.find((p) => p.slot === player)?.faction ?? -1,
    centre: [worldW / 2, worldH / 2],
  });
  const healthBars = new HealthBars(scene);
  const qualityTarget: QualityTarget = {
    get pixelRatio() {
      return renderer.getPixelRatio();
    },
    setPixelRatio: (ratio) => renderer.setPixelRatio(ratio),
    setShadows: (level) => {
      lighting.setLevel(level);
      units.setBlobShadows(level === "off");
    },
    setGround: (ground) => terrain.setDetail(ground === "full"),
  };
  /** Before a frame is drawn: moves Auto on, applies what it says, and tells whoever shows the tier. */
  const applyTier = (now: number): void => {
    drawn = quality.update(now, screenRatio, () => perf.recentIntervalMs(AUTO_WINDOW_FRAMES));
    applyQuality(drawn, qualityTarget);
    if (perf.tier === drawn.tier) return;
    perf.tier = telemetry.tier = drawn.tier;
    settingsPanel.setTier(drawn.tier);
  };
  const combatVfx = new CombatVfx(scene);
  const tickClock = new TickClock();
  const history = new SnapshotHistory();
  const interp = new EntityInterpolator();
  const groundAt = (x: number, z: number) => {
    const cx = Math.min(info.width - 1, Math.max(0, Math.floor(x / CELL_SIZE)));
    const cz = Math.min(info.height - 1, Math.max(0, Math.floor(z / CELL_SIZE)));
    return (sim.heights[cz * info.width + cx] as number) * LEVEL_HEIGHT;
  };

  const combatFx = new CombatFx(scene, {
    biome: biomeId,
    factionOf: (player) => sim.matchState?.players.find((p) => p.slot === player)?.faction ?? -1,
    // The dying topple where they stood; big ones near the view kick the camera (nothing under reduced motion).
    onDeath: (d) => units.collapse(d.id, d.type, d.def, d.owner, d.x, d.z, d.expired),
    onShake: (intensity, x, z) => {
      const near = 1 - Math.hypot(x - rts.targetX, z - rts.targetZ) / rts.distance;
      if (near > 0) rts.nudge(intensity * near, x, z);
    },
    onWater: (x, z) => {
      const cx = Math.min(info.width - 1, Math.max(0, Math.floor(x / CELL_SIZE)));
      const cz = Math.min(info.height - 1, Math.max(0, Math.floor(z / CELL_SIZE)));
      return sim.terrain[cz * info.width + cx] === TerrainType.Water;
    },
  });
  // Shots are the sim's: it says when each leaves and when it lands.
  const shots = new ShotFeed();
  const onShot = (event: ShotEvent, firedTick: number): void => {
    combatVfx.fire(event, firedTick, groundAt);
    const m = combatVfx.muzzle;
    if (!fog.isAlly(event.player) && !fog.seesPoint(m.x, m.z)) return;
    const look = projectileFor(event.attackerType, event.def);
    combatFx.shot(look.damage, look.heavy, m.x, m.y, m.z);
    units.fire(event.attacker);
    gameSfx.shot(event.attackerType, event.def, m.x, m.z);
  };
  const onImpact = (event: ImpactEvent): void => {
    const x = event.x / 65536;
    const z = event.y / 65536;
    if (!fog.seesPoint(x, z)) return;
    const look = projectileFor(event.attackerType, event.def);
    combatFx.hit(look, x, groundAt(x, z) + impactLift(event.air, event.lobbed), z);
    gameSfx.impact(event.attackerType, event.def, x, z, event.lobbed);
  };

  const powerAim = new PowerAimController();
  const powerPreview = new PowerPreviewRenderer(scene);
  const powerVfx = new PowerVfx(scene, {
    onShake: (intensity, x, z, isGlobal) => {
      if (isGlobal) {
        rts.nudge(intensity, rts.targetX, rts.targetZ);
        return;
      }
      const near = 1 - Math.hypot(x - rts.targetX, z - rts.targetZ) / (rts.distance * 1.35);
      if (near > 0) rts.nudge(intensity * Math.min(1, near * 1.15), x, z);
    },
  });
  let matchHudRef: MatchHud | null = null;
  let inputRef: InputController | null = null;
  const syncArmedHud = (): void => {
    matchHudRef?.setActivePowerSlot(powerAim.armedSlot);
    if (!powerAim.isArmed) canvas.style.cursor = inputRef?.attackMoveArmed ? "crosshair" : "";
  };

  // ---------------------------------------------------------------- input + minimap
  const input = new InputController({
    canvas,
    camera,
    rts,
    sim,
    info,
    localPlayer,
    scene,
    keybinds,
    canCommand: commandable,
    isPowerActive: () => powerAim.isArmed || powerAim.isDragging,
    onSelect: () => {
      gameSfx.play("select");
      tutorial.complete("select");
    },
    onOrder: (order) => {
      gameSfx.play(order === SmartOrder.Attack || order === SmartOrder.AttackMove ? "attackOrder" : "orderAck");
      tutorial.complete("move");
    },
    onTerraform: () => tutorial.complete("terraform"),
    onTerraformModeChange: (mode) => {
      if (mode !== "off" && powerAim.cancel()) {
        syncArmedHud();
        powerPreview.hide();
      }
    },
  });
  inputRef = input;
  const minimap = new Minimap({
    width: info.width,
    height: info.height,
    heights: sim.heights,
    terrain: sim.terrain,
    flags: sim.flags,
    biome: biomeId,
    localPlayer,
    teamPalette: settings.teamPalette,
    onPan: (wx, wz) => {
      rts.targetX = wx;
      rts.targetZ = wz;
    },
    onOrder: (wx, wz, attackMove) => {
      const selected = Array.from(input.selection.ids);
      if (selected.length === 0 || !commandable()) return;
      sim.send([
        {
          kind: CommandKind.Move,
          player: localPlayer,
          units: selected,
          x: Math.round(wx * 65536),
          y: Math.round(wz * 65536),
          flags: attackMove ? FLAG_ATTACK_MOVE : 0,
        },
      ]);
      gameSfx.play(attackMove ? "attackOrder" : "orderAck");
      tutorial.complete("move");
    },
  });

  const disasters = new DisasterTracker(view);
  const disasterOverlay = new DisasterOverlay(scene, {
    width: info.width,
    height: info.height,
    heights: terrain.shownHeights,
  });
  const disasterVfx = new DisasterVfx(scene, {
    width: info.width,
    height: info.height,
    camera,
    onRumble: (intensity, x, z) => {
      const kick = attenuateDisasterRumble(
        intensity,
        x,
        z,
        rts.targetX,
        rts.targetZ,
        rts.distance,
        rts.settings.reducedMotion,
      );
      if (kick > 0) rts.nudge(kick, x, z);
    },
  });
  terrain.onRemesh = (chunk) => disasterOverlay.remeshed(chunk);
  sim.onTerrain = (chunks) => {
    disasters.terrainChanged(chunks);
    terrain.onTerrain(chunks, performance.now());
    previewer.syncChunks(chunks, sim.heights, sim.terrain, sim.flags);
    if (!sim.catchUp.active) minimap.refreshTerrain(sim.heights, sim.terrain, sim.flags);
  };

  // ---------------------------------------------------------------- ghost preview (FL-031) + juice (FL-036)
  const ghost = new TerraformGhost(scene, BRUSH_RADIUS);
  const juice = new TerraformJuice(scene, biomeId);
  const replayStore = new ReplayStore();
  let replayAutoSaved = false;
  /** The match so far as a gzipped FLR2 file. Throws, with the reason, when it cannot be recorded faithfully. */
  const recordMatch = async (): Promise<{ file: Uint8Array; ticks: number; seed: number }> => {
    if (!opts.descriptor || isBench) throw new Error("This scene cannot be recorded.");
    const data = await sim.exportReplay();
    const replay = buildReplay(opts.descriptor, data, {
      outcome: sim.matchState?.outcome ?? null,
      endResult: relayEndResult(session?.matchEnd ?? null),
      map: opts.embedMap,
      startedAtUnixMs,
    });
    return { file: await encodeReplayFile(replay), ticks: replay.endTick, seed: data.seed };
  };
  const startedAtUnixMs = Date.now();
  const saveToHistory = (): void => {
    if (isReplay || isBench || replayAutoSaved) return;
    replayAutoSaved = true;
    void recordMatch()
      .then(({ file, ticks, seed }) => {
        const nowMs = Date.now();
        return replayStore.save({
          id: `local-${nowMs}-${seed}`,
          name: `${mapId}-${matchMode}-seed-${seed}`,
          savedAtMs: nowMs,
          mapId,
          mode: matchMode,
          ticks,
          seed,
          bytes: file.byteLength,
          data: file,
        });
      })
      .then(() => refreshRecentReplays())
      .catch((err: unknown) => console.warn("[replay] match not saved to history:", err));
  };
  /** Checks a replay file in place, so that a refusal is shown here, then reloads into playback. */
  const openReplay = async (file: Uint8Array): Promise<void> => {
    try {
      await loadReplayMatch(file);
      storePendingReplay(file);
    } catch (err) {
      showReplayNotice(err instanceof Error ? err.message : String(err));
      return;
    }
    leaveMatch();
    const nextUrl = new URL(location.href);
    for (const key of ["replayId", "match", "join", "token", "spectate", "t"]) nextUrl.searchParams.delete(key);
    nextUrl.searchParams.set("replay", "1");
    location.href = nextUrl.toString();
  };
  let multiplayerPanelRef: MultiplayerPanel | null = null;
  const refreshRecentReplays = (): void => {
    void replayStore
      .list()
      .then((items) => multiplayerPanelRef?.setRecentReplays(items))
      .catch(() => {});
  };

  let lastEarthworksSfx = 0;
  const feedback = new MatchFeedback({
    localPlayer,
    isSpectator: isSpectator || isReplay || isBench,
    onJump: (wx, wz) => rts.centerOn(wx, wz),
  });
  const heightGrid = { width: info.width, height: info.height, heights: sim.heights };

  sim.onEvents = (events, tick) => {
    shots.push(tick, events);
    feedback.events(events);
    for (const ev of events) {
      if (ev.type === "shot" || ev.type === "impact") continue;
      if (ev.type === "earthworks") {
        // Dust follows the sweep: at both ends of the slice. Disasters (no player) are public.
        const ally = ev.player === NEUTRAL_PLAYER || fog.isAlly(ev.player);
        for (const cell of [ev.cells[0], ev.cells[ev.cells.length - 1]]) {
          if (cell === undefined) continue;
          const wx = ((cell % info.width) + 0.5) * CELL_SIZE;
          const wz = (Math.floor(cell / info.width) + 0.5) * CELL_SIZE;
          if (!ally && !fog.seesPoint(wx, wz)) continue;
          juice.sim.emitEdit(wx, groundAt(wx, wz), wz, 0, ev.delta);
          const now = performance.now();
          if (now - lastEarthworksSfx > 400) {
            lastEarthworksSfx = now;
            gameSfx.terraform({ ok: true, reason: "", delta: ev.delta, x: wx, z: wz, mine: ev.player === localPlayer });
          }
        }
        continue;
      }
      if (ev.type === "bounty") {
        const wx = (ev.cx + 0.5) * CELL_SIZE;
        const wz = (ev.cy + 0.5) * CELL_SIZE;
        if (ev.player === localPlayer || fog.isAlly(ev.player) || fog.seesPoint(wx, wz)) {
          const wy = groundAt(wx, wz);
          bounties.add(wx, wy + 2, wz, ev.amount, performance.now());
          juice.sim.emitEdit(wx, wy, wz, 0, -1);
          gameSfx.play("cpCapture");
        }
        continue;
      }
      if (ev.type === "repair") {
        const wx = ev.x / 65536;
        const wz = ev.y / 65536;
        if (ev.player === localPlayer || fog.isAlly(ev.player) || fog.seesPoint(wx, wz)) {
          combatFx.repair(wx, groundAt(wx, wz) + 0.9, wz);
        }
        continue;
      }
      if (ev.type === "power") {
        const x = (ev.cx + 0.5) * CELL_SIZE;
        const z = (ev.cy + 0.5) * CELL_SIZE;
        // By team, not `fog.isAlly`, which counts everyone when fog is off.
        if (playerTeams[ev.player] === playerTeams[localPlayer]) gameSfx.play("powerCast");
        else {
          const seen = fog.isAlly(ev.player) || fog.seesPoint(x, z);
          if (seen) gameSfx.play("telegraphWarning");
          // A catch-up replays old casts.
          if (!sim.catchUp.active) feedback.enemyPower({ powerId: ev.power, seen, at: [x, z] });
        }
        powerVfx.onPowerEvent(ev, tick, {
          groundAt,
          focusX: rts.targetX,
          focusZ: rts.targetZ,
          gridWidth: info.width,
          gridHeight: info.height,
          matchState: sim.matchState,
          reducedMotion: rts.settings.reducedMotion,
          canSee: (player, wx, wz, radiusM) =>
            playerTeams[player] === playerTeams[localPlayer] || fog.isAlly(player) || fog.seesArea(wx, wz, radiusM),
        });
        continue;
      }
      if (ev.type === "disaster") {
        if (!sim.catchUp.active) gameSfx.disaster(ev.phase, ev.disasterId);
        continue;
      }
      if (ev.type === "matchEnd") {
        const myTeam = sim.matchState?.players.find((p) => p.slot === localPlayer)?.team ?? 0;
        gameSfx.play(ev.winnerTeam === myTeam ? "victory" : "defeat");
        saveToHistory();
        continue;
      }
      if (ev.type !== "terraform") continue;
      const wx = (ev.cx + 0.5) * CELL_SIZE;
      const wz = (ev.cy + 0.5) * CELL_SIZE;
      const wy = groundAt(wx, wz);
      // Enemy edits in fog are not announced.
      if (ev.player === localPlayer || (ev.ok && (fog.isAlly(ev.player) || fog.seesPoint(wx, wz)))) {
        juice.onTerraform(wx, wy, wz, ev.radius, ev.delta, ev.ok);
        const mine = ev.player === localPlayer;
        gameSfx.terraform({ ok: ev.ok, reason: ev.reason, delta: ev.delta, x: wx, z: wz, mine });
      }
      if (ev.player === localPlayer) {
        if (ev.ok) rts.nudge(ev.delta === 0 ? 0.35 : 0.65, wx, wz);
        const side = ev.radius * 2 + 1;
        telemetry.recordTerraform({
          tick: sim.cur[0] ?? 0,
          source: "dozer",
          cells: side * side,
          delta: ev.delta,
          cost: ev.cost,
          ok: ev.ok,
          rejectedReason: ev.ok ? undefined : ev.reason,
          remeshMs: terrain.stats.ms,
        });
      }
    }
  };

  // ---------------------------------------------------------------- audio state change tracking
  const prevBuildingState = new Map<number, number>();
  const prevCpOwner: number[] = [];
  const playerLabel = createPlayerLabel(opts.playerNames, opts.descriptor?.slots);
  const takeoverNotice = new TakeoverNotice(isSpectator ? -1 : localPlayer, playerLabel);
  sim.onMatchState = (state) => {
    syncPlayerTeams(state);
    powerVfx.syncMatchState(state, info.width, info.height);
    if (powerAim.isArmed && (state.outcome || aiHoldsOurSlot())) {
      powerAim.cancel();
      syncArmedHud();
      powerPreview.hide();
    }
    const back = relay ? takeoverNotice.update(state) : null;
    if (back !== null) multiplayerPanelRef?.showToast(back);
    if (aiHoldsOurSlot()) commandNotice.held();
    // While catching up, only remember the state: these builds and captures happened long ago.
    const play = (cue: "buildStart" | "buildComplete" | "cpCapture") => {
      if (!sim.catchUp.active) gameSfx.play(cue);
    };
    for (const hub of state.hubs) {
      if (hub.owner !== localPlayer) continue;
      for (const sock of hub.sockets) {
        if (sock.entityId === NO_ENTITY) continue;
        const prev = prevBuildingState.get(sock.entityId);
        if (prev === undefined && sock.buildLeft > 0) play("buildStart");
        else if (prev !== undefined && prev > 0 && sock.buildLeft === 0) play("buildComplete");
        prevBuildingState.set(sock.entityId, sock.buildLeft);
      }
    }
    for (const cp of state.controlPoints) {
      const prev = prevCpOwner[cp.index];
      if (prev !== undefined && prev !== cp.ownerTeam && cp.ownerTeam !== 255) {
        play("cpCapture");
      }
      prevCpOwner[cp.index] = cp.ownerTeam;
    }
  };

  // ---------------------------------------------------------------- settings, multiplayer, disaster banner, replay bar & match HUD
  const currentLeaderId = (): string => sim.matchState?.players.find((p) => p.slot === localPlayer)?.leader || leaderId;

  const sendPowerCast = (intent: CastPowerIntent): void => {
    if (!commandable()) return;
    if (intent.power.targeting === "line") {
      powerVfx.recordLocalLineCast(
        localPlayer,
        intent.power.id,
        intent.cx,
        intent.cy,
        intent.cx2,
        intent.cy2,
        sim.cur[0] ?? 0,
      );
    }
    sim.send([
      {
        kind: CommandKind.CastPower,
        player: localPlayer,
        slot: intent.slot,
        cx: intent.cx,
        cy: intent.cy,
        cx2: intent.cx2,
        cy2: intent.cy2,
      },
    ]);
    tutorial.complete("power");
  };

  /** The API takes shipped maps only; anything else leaves the choice to it. */
  const resolveOnlineMap = (mode: "1v1" | "2v2" | "coop"): string | undefined => {
    if (mode !== "1v1" && (mapId === "sunlit-canyon" || mapId === "crystal-marsh")) return "snow-ridge";
    return SHIPPED_ONLINE_MAPS.has(mapId) ? mapId : undefined;
  };

  const navigateToOnlineMatch = (
    matchId: string,
    relayUrl: string,
    token: string,
    overrideMapId?: string,
    overrideMode?: string,
    descriptor?: MatchDescriptor,
    names?: string[],
  ) => {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.delete("join");
    nextUrl.searchParams.delete("replay");
    nextUrl.searchParams.delete("replayId");
    nextUrl.searchParams.delete("spectate");
    nextUrl.searchParams.delete("t");
    nextUrl.searchParams.set("match", matchId);
    nextUrl.searchParams.set("relay", relayUrl);
    // The ticket goes to sessionStorage, never into the URL. A direct connect keeps a resumable session.
    const stored = loadActiveMatch();
    if (token || stored?.matchId !== matchId || stored.relayUrl !== relayUrl) {
      saveActiveMatch({
        matchId,
        relayUrl,
        token,
        playerId: -1,
        simVersion: info.simVersion,
        contentVersion: info.contentVersion,
        resumeToken: "",
        ...(descriptor ? { descriptor } : {}),
        ...(names?.length ? { names } : {}),
      });
    }
    nextUrl.searchParams.set("api", opts.apiUrl ?? DEFAULT_API_URL);
    nextUrl.searchParams.set("map", overrideMapId ?? mapId);
    if (overrideMode) nextUrl.searchParams.set("mode", overrideMode);
    nextUrl.searchParams.set("leader", leaderId);
    nextUrl.searchParams.set("disasters", disastersMode);
    // Only a development relay reads this: otherwise the descriptor decides.
    if (descriptor) nextUrl.searchParams.delete("fog");
    location.href = nextUrl.toString();
  };

  const connectWithGrant = (matchId: string, grant: Grant, names: string[]): void => {
    const { descriptor, relayUrl, ticket } = grant;
    navigateToOnlineMatch(matchId, relayUrl, ticket, descriptor.map.id, descriptor.mode, descriptor, names);
  };

  /** Keep `?join=CODE` in the URL while in a lobby, so that a reload comes back to the same seat. */
  const setJoinParam = (code: string | null): void => {
    const url = new URL(location.href);
    if ((url.searchParams.get("join") ?? null) === code) return;
    if (code) url.searchParams.set("join", code);
    else url.searchParams.delete("join");
    window.history.replaceState(window.history.state, "", url);
  };

  const closeLobby = (): void => {
    setJoinParam(null);
    multiplayerPanel.setLobbyState({ joinCode: null, shareUrl: null, lobby: null, entering: false });
  };

  const lobby = new LobbyController({
    api: apiClient,
    seatStore: tabStorage(),
    onLobby: (view) => {
      const share = new URL(`${location.origin}${location.pathname}`);
      share.searchParams.set("join", view.joinCode);
      if (params.has("api")) share.searchParams.set("api", params.get("api") ?? "");
      setJoinParam(view.joinCode);
      multiplayerPanel.setLobbyState({
        entering: false,
        joinCode: view.joinCode,
        shareUrl: share.toString(),
        lobby: view,
        message: "",
      });
    },
    onGrant: (view, grant) => connectWithGrant(view.matchId, grant, lobbySlotNames(view.slots)),
    onError: (message, closed) => {
      if (closed) closeLobby();
      multiplayerPanel.setLobbyState({ message, messageIsError: true });
    },
  });

  const joinLobby = (code: string): void => {
    queue.cancel();
    multiplayerPanel.setLobbyState({
      entering: true,
      queuing: false,
      message: "Joining lobby…",
      messageIsError: false,
    });
    void lobby.join(
      code.toUpperCase(),
      { leader: multiplayerPanel.selectedLeader, simVersion: info.simVersion, contentVersion: info.contentVersion },
      multiplayerPanel.displayName,
    );
  };

  /** Forget the stored match: the player is leaving it on purpose. */
  const leaveMatch = (): void => {
    disasterVfx.reset();
    queue.cancel();
    lobby.leave();
    relay?.close();
    clearActiveMatch();
  };

  const queue = new QueueController({
    api: apiClient,
    onStatus: ({ busy }) => {
      multiplayerPanel.setLobbyState({ queuing: true, queueText: busy ?? "Searching for a match…" });
    },
    onMatched: (ticket) =>
      connectWithGrant(ticket.matchId, ticket, queueSlotNames(ticket, apiClient.currentGuest()?.displayName ?? "")),
    onError: (message) => {
      multiplayerPanel.setLobbyState({ queuing: false, message, messageIsError: true });
    },
  });

  const disasterBanner = new DisasterBanner(fogRule);
  const coverHint = new CoverHint();
  const selectionBar = new SelectionBar({
    localPlayer,
    onRecallGroup: (group, focus) => {
      input.recallGroup(group, focus);
    },
    onFilterGroup: (targetType, targetDef, remove) => {
      const next = filterSelectionByGroup(sim.cur, input.selection, targetType, targetDef, remove);
      input.selection.set(next);
      if (next.length > 0) gameSfx.play("select");
    },
  });
  selectionBar.dockAbove(feedback.readoutElement);
  selectionBar.dockAbove(coverHint.element);
  selectionBar.dockAbove(input.promptElement);
  const bounties = new BountyPopups();
  const multiplayerPanel = new MultiplayerPanel({
    defaultRelayUrl: DEFAULT_RELAY_URL,
    inMatch: Boolean(relay),
    onUiClick: () => gameSfx.play("uiClick"),
    defaultLeader: leaderId,
    onPickLeader: (leader) => void lobby.pick({ leader }),
    onPickSlot: (slot) => void lobby.pick({ slot }),
    onReady: (ready) => void lobby.ready(ready),
    onSetBot: (slot, bot) => void lobby.setBot(slot, bot),
    onLaunchMatch: () => void lobby.launch(),
    onLeaveLobby: () => {
      lobby.leave();
      closeLobby();
    },
    defaultFog: fogRule,
    onCreateMatch: (mode) => {
      queue.cancel();
      // A link we were invited by no longer says where we are.
      setJoinParam(null);
      multiplayerPanel.setLobbyState({
        entering: true,
        queuing: false,
        message: "Creating lobby…",
        messageIsError: false,
      });
      void lobby.create(
        {
          mapId: resolveOnlineMap(mode),
          mode,
          maxPlayers: mode === "1v1" ? 2 : 4,
          disasters: disastersMode,
          fog: multiplayerPanel.selectedFog,
          leader: multiplayerPanel.selectedLeader,
          simVersion: info.simVersion,
          contentVersion: info.contentVersion,
        },
        multiplayerPanel.displayName,
      );
    },
    onJoinMatch: joinLobby,
    onDismissInvite: () => setJoinParam(null),
    onQuickPlay: (mode) => {
      queue.cancel();
      lobby.leave();
      closeLobby();
      multiplayerPanel.setLobbyState({ queuing: true, queueText: `Searching for ${mode} match…` });
      queue.start({
        mode,
        mapId: resolveOnlineMap(mode),
        leader: multiplayerPanel.selectedLeader,
        displayName: multiplayerPanel.displayName,
        simVersion: info.simVersion,
        contentVersion: info.contentVersion,
      });
    },
    onCancelQuickPlay: () => {
      queue.cancel();
      multiplayerPanel.setLobbyState({ queuing: false, message: "Queue cancelled." });
    },
    onConnectDirect: (relayUrl, matchId) => {
      navigateToOnlineMatch(matchId, relayUrl, "");
    },
    onSpectateMatch: (relayUrl, matchId) => {
      void (async () => {
        leaveMatch();
        // A match the API formed needs a spectate ticket; a development relay needs none.
        const grant = await apiClient.spectateMatch(matchId).catch(() => null);
        const relayTarget = grant?.relayUrl ?? relayUrl;
        if (grant) {
          saveActiveMatch({
            matchId,
            relayUrl: relayTarget,
            token: grant.ticket,
            playerId: -1,
            simVersion: info.simVersion,
            contentVersion: info.contentVersion,
            resumeToken: "",
          });
        }
        const nextUrl = new URL(location.href);
        nextUrl.searchParams.delete("replay");
        nextUrl.searchParams.delete("replayId");
        nextUrl.searchParams.delete("token");
        nextUrl.searchParams.delete("join");
        nextUrl.searchParams.delete("t");
        nextUrl.searchParams.set("match", matchId);
        nextUrl.searchParams.set("relay", relayTarget);
        nextUrl.searchParams.set("spectate", "1");
        nextUrl.searchParams.set("map", grant?.descriptor.map.id ?? mapId);
        nextUrl.searchParams.set("api", opts.apiUrl ?? DEFAULT_API_URL);
        location.href = nextUrl.toString();
      })();
    },
    onPlayLocalReplay: (id) => {
      void replayStore.get(id).then((rec) => {
        if (!rec) return;
        // Records without FLR2 data are old JSON replays; let the loader word the refusal.
        void openReplay(rec.data ?? new TextEncoder().encode(rec.json ?? "{}"));
      });
    },
    onQuickPing: (kind) => {
      if (!isSpectator) relay?.sendQuickPing(kind, Math.round(rts.targetX), Math.round(rts.targetZ));
    },
    onDownloadDesyncReport: () => {
      // Uploaded automatically by the session; this only saves a local copy.
      const report = session?.lastReport;
      if (!report) return;
      downloadFile(
        `faultline-desync-${report.matchId}-${report.tick}.json`,
        JSON.stringify(report, null, 2),
        "application/json",
      );
    },
  });
  multiplayerPanelRef = multiplayerPanel;
  refreshRecentReplays();
  if (opts.joinCode) {
    if (lobby.joinsAtOnce(opts.joinCode, multiplayerPanel.displayName)) {
      multiplayerPanel.show();
      joinLobby(opts.joinCode);
    } else {
      multiplayerPanel.invite(opts.joinCode.toUpperCase());
    }
  }

  session?.listenQuickPings((msg) => {
    // The relay stamps every ping with its sender, and leaves a 0 out of the JSON (`omitempty`).
    const sender = playerLabel(msg.playerId ?? 0);
    multiplayerPanel.showToast({ sender, kind: msg.kind, x: msg.x, y: msg.y });
  });

  const pauseForMenu = menuPause(sim, { online: Boolean(relay), replay: isReplay, spectator: isSpectator });
  const settingsPanel = new SettingsPanel({
    initialSettings: { ...settings, quality: urlQuality ?? settings.quality },
    initialKeybinds: keybinds,
    onSettingsChange: (next) => {
      // The panel shows `?quality=` while it holds. Changing another setting must not save it.
      const chosen = next.quality !== (urlQuality ?? settings.quality);
      if (chosen) urlQuality = null;
      const saved = { ...next, quality: chosen ? next.quality : settings.quality };
      if (chosen) telemetry.recordSetting("quality", saved.quality);
      if (saved.shadows !== settings.shadows) telemetry.recordSetting("shadows", saved.shadows);
      settings = saved;
      saveClientSettings(saved);
      quality.set(urlQuality ?? saved.quality, saved.shadows);
      units.setTeamPalette(next.teamPalette);
      minimap.setTeamPalette(next.teamPalette);
      matchHudRef?.setTeamPalette(next.teamPalette);
      gameSfx.setLevels({
        masterVolume: next.masterVolume,
        sfxVolume: next.sfxVolume,
        ambientVolume: next.ambientVolume,
        muted: next.muted,
      });
      rts.updateSettings({ reducedMotion: next.reducedMotion });
      tutorial.setEnabled(next.tutorialEnabled && !isReplay && !isBench);
    },
    onKeybindsChange: (next) => {
      keybinds = next;
      saveKeybinds(next);
      input.setKeybinds(next);
    },
    onResetTutorial: () => {
      tutorial.reset();
    },
    onUiClick: () => {
      gameSfx.play("uiClick");
    },
    onOpenChange: (open) => pauseForMenu("settings", open),
  });

  const matchHud = new MatchHud({
    localPlayer,
    mapId,
    leaderId,
    aiBot,
    mode: matchMode,
    isSpectator,
    initialTeamPalette: settings.teamPalette,
    initialDisasters: disastersMode,
    initialFog: fogRule,
    onSetGameSpeed: !relay && !isReplay && !isSpectator ? (speed) => sim.setSpeed(speed) : undefined,
    onTogglePause: !relay && !isReplay && !isSpectator ? (paused) => sim.setRunning(!paused) : undefined,
    onSetupToggle: (open) => pauseForMenu("setup", open),
    onCommand: (cmd) => {
      if (!commandable()) return;
      sim.send([cmd]);
      gameSfx.play("uiClick");
      if (cmd.kind === CommandKind.Build) tutorial.complete("build");
      else if (cmd.kind === CommandKind.Train) tutorial.complete("train");
    },
    onArmPower: (slot, targeting) => {
      if (isSpectator) return;
      const power = resolveLeaderPower(currentLeaderId(), slot);
      const instant = isInstantPowerTargeting(targeting);
      if (instant && !commandable()) return;
      gameSfx.play("uiClick");
      if (instant) {
        input.disarmAttackMove();
        powerAim.cancel();
        syncArmedHud();
        powerPreview.hide();
        const target = resolveInstantCastCell(targeting, info.width, info.height, rts.targetX, rts.targetZ);
        sim.send([
          {
            kind: CommandKind.CastPower,
            player: localPlayer,
            slot,
            cx: target.cx,
            cy: target.cy,
            cx2: 0,
            cy2: 0,
          },
        ]);
        tutorial.complete("power");
        if (power) {
          const { signature } = leaderPreviewColors(power.leader);
          const label =
            targeting === "enemyBase" ? `${power.name} → Targeting enemy base!` : `${power.name} unleashed!`;
          powerPreview.flashNotice(label, signature, performance.now());
        }
      } else if (power) {
        const next = powerAim.arm(slot, power);
        if (next === "armed") {
          input.disarmAttackMove();
          input.terraformMode = "off";
          input.cancelDrag();
        } else {
          powerPreview.hide();
        }
        syncArmedHud();
      }
    },
    isKeyBound: (code) => code in keybinds,
    hotkeysBlocked: () =>
      settingsPanel.isOpen || multiplayerPanel.isOpen || document.getElementById("start-card") !== null,
    getMatchStats: () => feedback.stats,
    onOutcome: () => tutorial.hide(),
    onSetTerraform: (mode) => {
      if (isSpectator) return;
      gameSfx.play("uiClick");
      input.terraformMode = mode;
      if (mode !== "off") {
        powerAim.cancel();
        syncArmedHud();
        powerPreview.hide();
      }
    },
    getTerraformMode: () => input.terraformMode,
    onNewMatch: (next) => {
      leaveMatch();
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.delete("replay");
      nextUrl.searchParams.delete("replayId");
      nextUrl.searchParams.delete("match");
      nextUrl.searchParams.delete("join");
      nextUrl.searchParams.delete("token");
      nextUrl.searchParams.delete("spectate");
      nextUrl.searchParams.delete("t");
      nextUrl.searchParams.set("mode", next.mode);
      nextUrl.searchParams.set("map", next.map);
      nextUrl.searchParams.set("leader", next.leader);
      nextUrl.searchParams.set("ai", next.ai);
      nextUrl.searchParams.set("disasters", next.disasters);
      nextUrl.searchParams.set("fog", next.fog ? "1" : "0");
      nextUrl.searchParams.set("seed", String(Math.floor(Math.random() * 1_000_000)));
      location.href = nextUrl.toString();
    },
    onOpenMultiplayer: () => {
      gameSfx.play("uiClick");
      multiplayerPanel.toggle();
    },
    onOpenSettings: () => {
      gameSfx.play("uiClick");
      settingsPanel.toggle();
    },
    onExportReplay: () => {
      gameSfx.play("uiClick");
      // While watching a replay, "save" hands back the file being watched.
      const file = opts.replay
        ? Promise.resolve({ file: opts.replay.file, seed: opts.replay.replay.descriptor.seed })
        : recordMatch();
      void file
        .then(({ file: bytes, seed }) => downloadFile(`faultline-${mapId}-${seed}.flr`, bytes, REPLAY_CONTENT_TYPE))
        .catch((err: unknown) => showReplayNotice(err instanceof Error ? err.message : String(err)));
    },
    onLoadReplayFile: (file) => {
      gameSfx.play("uiClick");
      void file.arrayBuffer().then((bytes) => openReplay(new Uint8Array(bytes)));
    },
  });
  matchHudRef = matchHud;

  const replay = opts.replay;
  const replayBar = replay
    ? new ReplayBar({
        totalTicks: replay.replay.endTick,
        onTogglePlay: (playing) => sim.setRunning(playing),
        onSpeedChange: (speed) => sim.setSpeed(speed),
        onSeek: (targetTick) => {
          disasterVfx.reset();
          void sim.seekReplay(targetTick);
        },
        onShareReplay: async () => {
          try {
            const id = replay.id ?? (await apiClient.uploadReplay(replay.file, REPLAY_CONTENT_TYPE)).id;
            const shareUrl = `${location.origin}${location.pathname}?replayId=${encodeURIComponent(id)}&t=${sim.cur[0] ?? 0}&api=${encodeURIComponent(opts.apiUrl ?? DEFAULT_API_URL)}`;
            try {
              await navigator.clipboard?.writeText(shareUrl);
            } catch {
              // Ignore clipboard permission denials; still return the URL.
            }
            return shareUrl;
          } catch {
            return null;
          }
        },
        onExit: () => {
          const nextUrl = new URL(location.href);
          nextUrl.searchParams.delete("replay");
          nextUrl.searchParams.delete("replayId");
          nextUrl.searchParams.delete("t");
          location.href = nextUrl.toString();
        },
      })
    : isSpectator
      ? new ReplayBar({
          totalTicks: 0,
          isSpectator: true,
          onTogglePlay: () => {},
          onSpeedChange: () => {},
          onExit: () => {
            leaveMatch();
            const nextUrl = new URL(location.href);
            nextUrl.searchParams.delete("match");
            nextUrl.searchParams.delete("join");
            nextUrl.searchParams.delete("relay");
            nextUrl.searchParams.delete("token");
            nextUrl.searchParams.delete("spectate");
            location.href = nextUrl.toString();
          },
        })
      : null;

  if (replay) {
    sim.onReplayMismatch = (mismatch) => replayBar?.showError(mismatchMessage(mismatch));
    if (sim.replayMismatch) sim.onReplayMismatch(sim.replayMismatch);
  }

  // ---------------------------------------------------------------- pointer picking + power cast
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  let hoverCell: [number, number] | null = null;
  let cursorX = 0;
  let cursorY = 0;

  const inFriendlyRange = (wx: number, wz: number, rangeM: number): boolean => {
    if (rangeM <= 0) return true;
    const snap = sim.cur;
    const count = snap[1] ?? 0;
    const r2 = rangeM * rangeM;
    let hasFriendly = false;
    for (let i = 0; i < count; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      if (snap[o + SnapField.Owner] !== localPlayer) continue;
      hasFriendly = true;
      const ex = (snap[o + SnapField.X] as number) / 65536;
      const ez = (snap[o + SnapField.Y] as number) / 65536;
      const dx = ex - wx;
      const dz = ez - wz;
      if (dx * dx + dz * dz <= r2) return true;
    }
    return !hasFriendly;
  };

  const aimEvalOptions = () => ({
    width: info.width,
    height: info.height,
    fogActive: fog.active,
    seesPoint: (wx: number, wz: number) => fog.seesPoint(wx, wz),
    inRange: inFriendlyRange,
    cameraYaw: rts.yaw,
  });

  const pick = (clientX: number, clientY: number): [number, number] | null => {
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const hit = input.groundUnder(clientX - r.left, clientY - r.top);
    if (hit) return [hit.cx, hit.cy];
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const meshHit = raycaster.intersectObjects(chunkMeshes, false)[0];
    if (!meshHit?.face) return null;
    const p = meshHit.point.clone().addScaledVector(meshHit.face.normal, -0.05);
    const x = Math.floor(p.x / CELL_SIZE);
    const y = Math.floor(p.z / CELL_SIZE);
    if (x < 0 || y < 0 || x >= info.width || y >= info.height) return null;
    return [x, y];
  };

  const pickAim = (
    clientX: number,
    clientY: number,
    fallbackPlaneY?: number,
  ): { cell: [number, number] | null; wx: number | null; wz: number | null } => {
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return { cell: null, wx: null, wz: null };
    const px = clientX - r.left;
    const py = clientY - r.top;
    const hit = input.groundUnder(px, py);
    if (hit) return { cell: [hit.cx, hit.cy], wx: hit.x, wz: hit.z };
    const cell = pick(clientX, clientY);
    if (cell) return { cell, wx: (cell[0] + 0.5) * CELL_SIZE, wz: (cell[1] + 0.5) * CELL_SIZE };
    if (fallbackPlaneY !== undefined) {
      ndc.set((px / r.width) * 2 - 1, -(py / r.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      const dy = raycaster.ray.direction.y;
      if (Math.abs(dy) > 1e-4) {
        const t = (fallbackPlaneY - raycaster.ray.origin.y) / dy;
        if (t > 0) {
          return {
            cell: null,
            wx: raycaster.ray.origin.x + raycaster.ray.direction.x * t,
            wz: raycaster.ray.origin.z + raycaster.ray.direction.z * t,
          };
        }
      }
    }
    return { cell: null, wx: null, wz: null };
  };

  let dragAnchorPlaneY = 0;

  canvas.addEventListener(
    "pointermove",
    (e) => {
      cursorX = e.clientX;
      cursorY = e.clientY;
      if (!isSpectator && powerAim.isArmed) {
        const picked = pickAim(e.clientX, e.clientY, powerAim.isDragging ? dragAnchorPlaneY : undefined);
        hoverCell = picked.cell;
        powerAim.hover(picked.cell, picked.wx, picked.wz);
        if (powerAim.isDragging) e.stopPropagation();
        return;
      }
      hoverCell = pick(e.clientX, e.clientY);
    },
    { capture: true },
  );
  canvas.addEventListener("pointerleave", () => {
    hoverCell = null;
    if (!powerAim.isDragging) powerAim.hover(null, null, null);
  });
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (isSpectator || !powerAim.isArmed) return;
      e.stopPropagation();
      if (e.button === 2) {
        e.preventDefault();
        powerAim.cancel();
        syncArmedHud();
        powerPreview.hide();
        return;
      }
      if (e.button === 0) {
        if (!commandable()) {
          powerAim.cancel();
          syncArmedHud();
          powerPreview.hide();
          return;
        }
        const picked = pickAim(e.clientX, e.clientY);
        hoverCell = picked.cell;
        const res = powerAim.pointerDown(0, picked.cell, picked.wx, picked.wz, aimEvalOptions());
        if (res.kind === "dragging") {
          if (picked.cell) {
            dragAnchorPlaneY = groundAt((picked.cell[0] + 0.5) * CELL_SIZE, (picked.cell[1] + 0.5) * CELL_SIZE);
          }
          try {
            canvas.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic pointer events without an active pointer id need no capture.
          }
          gameSfx.play("uiClick");
        } else if (res.kind === "cast") {
          sendPowerCast(res.intent);
          syncArmedHud();
          powerPreview.hide();
        } else if (res.kind === "blocked") {
          const wx = picked.wx ?? rts.targetX;
          const wz = picked.wz ?? rts.targetZ;
          gameSfx.terraform({ ok: false, reason: res.reason, delta: 0, x: wx, z: wz, mine: true });
        }
      }
    },
    { capture: true },
  );
  window.addEventListener(
    "pointerup",
    (e) => {
      if (isSpectator || !powerAim.isDragging || e.button !== 0) return;
      e.stopPropagation();
      const picked = pickAim(e.clientX, e.clientY, dragAnchorPlaneY);
      const intent = powerAim.pointerUp(0, picked.wx, picked.wz, aimEvalOptions());
      if (intent) sendPowerCast(intent);
      syncArmedHud();
      powerPreview.hide();
    },
    { capture: true },
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && powerAim.isArmed) {
        e.preventDefault();
        e.stopPropagation();
        powerAim.cancel();
        syncArmedHud();
        powerPreview.hide();
      }
    },
    { capture: true },
  );
  window.addEventListener("blur", () => {
    if (powerAim.isDragging) {
      powerAim.cancel();
      syncArmedHud();
      powerPreview.hide();
    }
  });

  const badge = new PlaytestBadge({
    meta: resolveBuildMeta(import.meta.env),
    backend,
    transport: sim.transport,
    seed: opts.descriptor?.seed,
    getDozerUses: () => telemetry.dozerUses,
  });

  if (import.meta.env.DEV || params.has("debug") || params.has("perf") || params.has("e2e"))
    (globalThis as { __faultline?: unknown }).__faultline = {
      backend,
      badge,
      input,
      rts,
      sim,
      camera,
      previewer,
      juice,
      terrain,
      gameSfx,
      perf,
      perfHud,
      telemetry,
      units,
      healthBars,
      lighting,
      combatVfx,
      combatFx,
      powerAim,
      powerPreview,
      powerVfx,
      matchHud,
      selectionBar,
      minimap,
      settingsPanel,
      multiplayerPanel,
      disasterBanner,
      disasterOverlay,
      disasterVfx,
      tutorial,
      replayBar,
    };

  settingsPanel.setTier(drawn.tier);

  window.addEventListener("pagehide", () => disasterVfx.dispose(), { once: true });
  window.addEventListener("resize", () => {
    // Zooming changes the ratio and the size.
    screenRatio = window.devicePixelRatio;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  });

  // ---------------------------------------------------------------- frame loop
  let last = performance.now();
  let lastPerfSampleAt = last;
  let fpsFrames = 0;
  let fpsTime = 0;
  let fps = 0;
  let smoothCpuMs = 0;
  const frames = new FrameClock();
  // No frame is drawn while the tab is hidden: the gap is not a frame's time.
  document.addEventListener("visibilitychange", () => frames.reset());
  /** The catch-up the view has been brought up to date after. */
  let settledCatchUp = 0;
  let firstFrame = true;
  let warmed = false;
  /** Brings what was left alone during a catch-up up to date, so that the next frame shows the present. */
  const settle = (now: number): void => {
    history.reset();
    tickClock.reset();
    disasters.reset();
    disasterVfx.reset();
    terrain.settle(now);
    minimap.refreshTerrain(sim.heights, sim.terrain, sim.flags);
    shots.clear();
    combatVfx.clearTracers();
    combatFx.clear();
    powerVfx.reset();
    units.reset();
    juice.clear();
    gameSfx.clear();
  };
  renderer.setAnimationLoop((timestamp) => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    // A match the relay ends (abandoned, time limit, ...) has no sim event, nor does an outcome reached while catching
    // up.
    if (session && (session.matchEnd || sim.matchState?.outcome)) saveToHistory();
    // The world is not drawn while the sim runs history: the catch-up screen, or the last frame, stays up.
    if (sim.catchUp.active) {
      frames.reset();
      if (firstFrame && !warmed) {
        // A page that has drawn nothing yet builds its shaders now rather than after the catch-up.
        warmed = true;
        applyTier(now);
        rts.update(0);
        void renderer.compileAsync(scene, camera);
      }
      return;
    }
    if (settledCatchUp !== sim.catchUp.count) {
      settledCatchUp = sim.catchUp.count;
      settle(now);
    }
    fpsFrames++;
    fpsTime += dt;
    if (fpsTime >= 0.5) {
      fps = Math.round(fpsFrames / fpsTime);
      fpsFrames = 0;
      fpsTime = 0;
    }
    const t0 = performance.now();
    applyTier(now);
    rts.update(dt);
    input.update(dt, rts.settings.reducedMotion);

    // Interpolate between the last two sim ticks; remesh dirty terrain within budget.
    const cur = sim.cur;
    if (history.push(cur)) tickClock.onSnapshot(cur[0], sim.curTime);
    const pair = history.sample(tickClock.renderTick(now));
    const shown = fog.filter(pair.to, shownBuffer);
    const shownState = fog.filterMatchState(sim.matchState, shown);
    if (fog.version !== fogShown) {
      fogShown = fog.version;
      terrain.setFog(fog);
      minimap.setFog(fog);
    }
    interp.update(pair.from, shown, pair.alpha);
    units.viewDistance = rts.distance;
    units.setReducedMotion(rts.settings.reducedMotion);
    units.update(shown, interp, groundAt, dt);
    healthBars.update(shown, interp, groundAt, input.selection, camera.quaternion, units.tops);
    coverHint.updateStatuses(selectionStatuses(shown, new Set(input.selection.ids), sim.terrain, info.width));
    if (!isSpectator) {
      selectionBar.update(shown, input.selection, input.groups, now);
    }
    const fromTick = pair.from[0] as number;
    const drawnTick = fromTick + pair.alpha * ((pair.to[0] as number) - fromTick);
    shots.drain(pair.to[0] as number, onShot, onImpact);
    combatVfx.update(
      dt,
      shown,
      interp,
      groundAt,
      shownState,
      settings.teamPalette,
      drawnTick,
      (player, x, z) => fog.isAlly(player) || fog.seesPoint(x, z),
    );
    combatFx.update({
      dt,
      all: pair.to,
      shown,
      interp,
      ground: groundAt,
      fog,
      camera,
      reducedMotion: rts.settings.reducedMotion,
    });
    terrain.update(now, rts.settings.reducedMotion);

    gameSfx.frame({
      dt,
      nowMs: now,
      listener: { x: rts.targetX, z: rts.targetZ, yaw: rts.yaw, distance: rts.distance },
      all: pair.to,
      sees: (owner, x, z) => fog.isAlly(owner) || fog.seesPoint(x, z),
    });

    if (!isSpectator && hoverCell && input.terraformActive) {
      previewer.syncSnapshot(fog.filter(cur, previewBuffer));
      const [hx, hy] = hoverCell;
      const preview = previewer.preview(hx, hy, BRUSH_RADIUS, input.terraformDelta, localPlayer, true, playerTeams);
      ghost.show(hx, hy, input.terraformDelta, preview, sim.heights, info.width, info.height, cursorX, cursorY);
    } else {
      ghost.hide();
    }

    const powerDesc = !isSpectator && powerAim.isArmed ? powerAim.describePreview(aimEvalOptions()) : null;
    if (!isSpectator && powerAim.isArmed) {
      canvas.style.cursor = powerDesc && !powerDesc.valid ? "not-allowed" : "crosshair";
    }
    powerPreview.update(powerDesc, groundAt, dt, now, cursorX, cursorY, rts.settings.reducedMotion);
    powerVfx.update({
      dt,
      drawnTick,
      ground: groundAt,
      camera,
      focusX: rts.targetX,
      focusZ: rts.targetZ,
      reducedMotion: rts.settings.reducedMotion,
      canSee: (player, wx, wz, radiusM) =>
        playerTeams[player] === playerTeams[localPlayer] || fog.isAlly(player) || fog.seesArea(wx, wz, radiusM),
    });

    juice.update(dt, groundAt);
    feedback.update({
      now,
      all: cur,
      shown,
      state: sim.matchState,
      grid: heightGrid,
      selected: input.selection.ids,
      hover: hoverCell,
    });
    matchHud.update(sim.matchState, now);
    // A match the relay ended gets no newer state to clear a disaster with.
    const disasterState = session?.matchEnd ? null : sim.matchState;
    const disaster = disasters.update(disasterState, drawnTick, shown, now, rts.settings.reducedMotion);
    disasterBanner.update(disaster, rts.settings.reducedMotion);
    disasterOverlay.update(disaster);
    disasterVfx.update(disaster, groundAt, dt, {
      focusX: rts.targetX,
      focusZ: rts.targetZ,
      reducedMotion: rts.settings.reducedMotion,
    });
    bounties.update(now, camera, rts.settings.reducedMotion);
    combatVfx.updateBeams(
      session?.matchEnd ? [] : sim.matchState?.sweeps,
      drawnTick,
      groundAt,
      (player, x, z) => fog.isAlly(player) || fog.seesPoint(x, z),
      rts.settings.reducedMotion,
    );
    if (relay) {
      const commandGate = gate();
      const aiTakeoverPlayers = (sim.matchState?.players ?? []).filter((p) => p.aiControlled).map((p) => p.slot);
      multiplayerPanel.setNetworkStatus({
        inMultiplayer: true,
        connectionState: relay.state,
        rttMs: relay.lastRttMs,
        inputDelayTicks: sim.inputDelayTicks,
        stalled: relay.checkStall(now),
        aiTakeoverPlayers,
        quietPlayers: session?.quiet.shown(sim.matchState?.players, isSpectator ? -1 : localPlayer),
        playerLabel,
        syncing: !isSpectator && (commandGate.resuming || !commandGate.level),
        command: commandNotice.update(now, commandGate),
        desyncTick: session?.desyncTick ?? null,
        matchEndText: session?.matchEnd ? matchEndMessage(session.matchEnd) : null,
        rejectText: session?.rejectText,
        spectating: isSpectator,
      });
    }
    replayBar?.update(cur[0] ?? 0);
    minimap.render(shown, shownState, rts.targetX, rts.targetZ, 36, now, disaster);

    lighting.update(camera);
    renderer.render(scene, camera);
    if (firstFrame) {
      firstFrame = false;
      opts.onFirstFrame?.();
      // Models are fetched only now: the match is already on screen and playable with the placeholder shapes.
      setTimeout(() => models.start(), 0);
    }
    const cpuMs = performance.now() - t0;
    smoothCpuMs = smoothCpuMs * 0.9 + cpuMs * 0.1;
    perf.shadows = lighting.level;
    perf.record({
      cpuMs,
      intervalMs: frames.frame(timestamp),
      simStepMs: sim.lastStepMs,
      remeshMs: terrain.stats.ms,
      drawCalls: renderer.info.render.drawCalls,
      triangles: renderer.info.render.triangles,
      unitDrawCalls: units.drawCalls,
      entities: cur[1] ?? 0,
    });
    perfHud.render(now);

    // ADR-0018: 1 perf summary sample per 30 s.
    if (now - lastPerfSampleAt >= 30_000) {
      lastPerfSampleAt = now;
      telemetry.recordPerf(perf.perfEvent());
    }

    if (showDebugHud) {
      const supply = Math.floor((cur[4 + localPlayer] ?? 0) / 65536);
      hud.textContent =
        `${backend} · ${sim.transport} · ${mapId}\n` +
        `FPS ${fps}  cpu ${smoothCpuMs.toFixed(1)} ms\n` +
        `tick ${cur[0]}  step ${sim.lastStepMs.toFixed(2)} ms\n` +
        `supply ${supply}  entities ${cur[1]}\n` +
        `draws ${renderer.info.render.drawCalls} (units ${units.drawCalls})  remesh ${terrain.stats.ms.toFixed(2)} ms\n` +
        `selected ${input.selection.size}  select ${input.lastSelectMs.toFixed(3)} ms  [F3 perf]` +
        (input.attackMoveArmed ? "\norder: attack-move" : "") +
        (input.terraformActive ? `\nbrush: ${input.terraformMode}` : "") +
        (powerAim.armedSlot !== null
          ? `\npower slot ${powerAim.armedSlot + 1}: ${powerAim.isDragging ? "dragging line" : "aiming"}`
          : "");
    }
  });

  return {
    backend,
    dispose: () => {
      disasterVfx.dispose();
      disasterOverlay.dispose();
      disasterBanner.dispose();
    },
  };
}

function findHub(sim: SimClient, player: number): [number, number] | null {
  const s = sim.cur;
  for (let i = 0; i < s[1]; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (s[o + SnapField.Type] === EntityType.Hub && s[o + SnapField.Owner] === player)
      return [s[o + SnapField.X] / 65536, s[o + SnapField.Y] / 65536];
  }
  return null;
}
