/**
 * Lazy-loaded game view (three.js). Kept out of the boot chunk so the shell paints
 * and the sim worker starts generating the map while three downloads.
 */
import { BIOMES, type BiomeId } from "@faultline/art-tokens";
import { CommandKind, type WelcomeMessage } from "@faultline/protocol";
import {
  CHUNK,
  EntityType,
  FLAG_ATTACK_MOVE,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import {
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  WebGPURenderer,
} from "three/webgpu";
import { GameSfx } from "./audio/game-sfx.ts";
import { sfxKindForEvent, TerraformSfx } from "./audio/terraform-sfx.ts";
import { RtsCamera } from "./camera.ts";
import { InputController } from "./input/controller.ts";
import { loadKeybinds, saveKeybinds } from "./input/keybinds.ts";
import { TerraformPreviewer } from "./input/terraform-preview.ts";
import { ApiClient, buildDesyncReport, type RelayClient } from "./net/index.ts";
import { FrameStats } from "./perf/frame-stats.ts";
import { PerfHud } from "./perf/perf-hud.ts";
import { CombatVfx } from "./render/combat-vfx.ts";
import { HealthBars } from "./render/health-bars.ts";
import { EntityInterpolator, SnapshotHistory, TickClock } from "./render/interpolation.ts";
import { TerraformGhost } from "./render/terraform-ghost.ts";
import { TerraformJuice } from "./render/terraform-juice.ts";
import { TerrainRenderer } from "./render/terrain-renderer.ts";
import { UnitsRenderer } from "./render/units-renderer.ts";
import {
  type ClientReplayDoc,
  downloadReplayJson,
  parseClientReplay,
  REPLAY_STORAGE_KEY,
  ReplayBar,
  serializeClientReplay,
} from "./replay/client-replay.ts";
import { ReplayStore } from "./replay/replay-store.ts";
import type { SimClient, WorldInfo } from "./sim-client.ts";
import { TelemetryLogger } from "./telemetry/telemetry.ts";
import { CELL_SIZE, LEVEL_HEIGHT, makeTerrainPalette, type TerrainView } from "./terrain-mesh.ts";
import { DisasterBanner } from "./ui/disaster-banner.ts";
import { MatchHud, type MatchMode } from "./ui/match-hud.ts";
import { Minimap } from "./ui/minimap.ts";
import { MultiplayerPanel } from "./ui/multiplayer-panel.ts";
import { PlaytestBadge, resolveBuildMeta } from "./ui/playtest-badge.ts";
import { loadClientSettings, SettingsPanel, saveClientSettings } from "./ui/settings-panel.ts";
import { TutorialGuide } from "./ui/tutorial.ts";

const BRUSH_RADIUS = 1;

import type {
  DesyncControlMessage,
  QuickPingControlMessage,
  ResumeStateControlMessage,
  SnapshotRequestControlMessage,
  TurnPacket,
} from "@faultline/protocol";

export interface EarlyRelayEvents {
  desync: DesyncControlMessage | null;
  quickPings: QuickPingControlMessage[];
  snapshotRequests: SnapshotRequestControlMessage[];
  resume: { snapshotBytes: Uint8Array; bufferedTurns: TurnPacket[]; meta: ResumeStateControlMessage } | null;
}

export interface StartGameOptions {
  bootStartMs?: number;
  biome?: BiomeId;
  mapId?: string;
  leaderId?: string;
  aiBot?: string;
  matchMode?: MatchMode;
  isSpectator?: boolean;
  disastersMode?: "off" | "light" | "chaos";
  replayDoc?: ClientReplayDoc;
  isBench?: boolean;
  relay?: RelayClient;
  welcome?: WelcomeMessage;
  apiUrl?: string;
  matchId?: string;
  earlyRelayEvents?: EarlyRelayEvents;
}

export interface GameHandle {
  backend: string;
}

async function createRenderer(canvas: HTMLCanvasElement): Promise<{ renderer: WebGPURenderer; backend: string }> {
  const params = new URLSearchParams(location.search);
  const wantWebGL = params.has("webgl") || !("gpu" in navigator);
  const make = async (forceWebGL: boolean) => {
    const r = new WebGPURenderer({ canvas, antialias: true, forceWebGL, powerPreference: "high-performance" });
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
  const biome = BIOMES[biomeId];
  const mapId = opts.mapId ?? "sunlit-canyon";
  const leaderId = opts.leaderId ?? "terra";
  const aiBot = opts.aiBot ?? "normal";
  const matchMode: MatchMode = opts.matchMode ?? "1v1";
  const isSpectator = opts.isSpectator === true;
  const disastersMode = opts.disastersMode ?? "light";
  const relay = opts.relay;
  const apiClient = new ApiClient({ baseUrl: opts.apiUrl ?? "http://localhost:8081" });
  const isReplay = Boolean(opts.replayDoc);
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

  // Spectators are strictly read-only; active lockstep players route commands through the relay.
  if (isSpectator) {
    sim.send = () => {};
    sim.onHash = () => {};
  } else if (relay) {
    sim.send = (cmds) => {
      const targetTick = (sim.cur[0] ?? 0) + sim.inputDelayTicks;
      relay.submit(targetTick, cmds);
    };
  }

  const showDebugHud = params.has("debug") || params.has("perf");
  hud.style.display = showDebugHud ? "block" : "none";

  let settings = loadClientSettings();
  let keybinds = loadKeybinds();

  const { renderer, backend } = await createRenderer(canvas);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  const worldW = info.width * CELL_SIZE;
  const worldH = info.height * CELL_SIZE;

  const scene = new Scene();
  scene.background = new Color(biome.sky);
  scene.fog = new Fog(biome.fog, 260, 620);
  scene.add(new HemisphereLight(new Color(biome.ambient), 0x6a5a48, 0.95));
  const sun = new DirectionalLight(new Color(biome.sun), biome.sunIntensity * 0.65);
  sun.position.set(-80, 160, 60);
  scene.add(sun);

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
    muted: settings.muted,
  });
  const sfx = new TerraformSfx();
  sfx.muted = settings.muted;

  const perf = new FrameStats(300);
  perf.backend = backend;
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
  const terrain = new TerrainRenderer(scene, view, {
    chunk: CHUNK,
    chunksX: info.chunksX,
    chunksY: info.chunksY,
    palette: terrainPalette,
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
  const units = new UnitsRenderer(scene, settings.teamPalette);
  const healthBars = new HealthBars(scene);
  const combatVfx = new CombatVfx(scene);
  const tickClock = new TickClock();
  const history = new SnapshotHistory();
  const interp = new EntityInterpolator();
  const groundAt = (x: number, z: number) => {
    const cx = Math.min(info.width - 1, Math.max(0, Math.floor(x / CELL_SIZE)));
    const cz = Math.min(info.height - 1, Math.max(0, Math.floor(z / CELL_SIZE)));
    return (sim.heights[cz * info.width + cx] as number) * LEVEL_HEIGHT;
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
    onSelect: () => tutorial.complete("select"),
    onOrder: () => {
      gameSfx.play("orderAck");
      tutorial.complete("move");
    },
    onTerraform: () => tutorial.complete("terraform"),
  });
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
      if (selected.length === 0) return;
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
      gameSfx.play("orderAck");
      tutorial.complete("move");
    },
  });

  sim.onTerrain = (chunks) => {
    terrain.onTerrain(chunks, performance.now());
    previewer.syncChunks(chunks, sim.heights, sim.terrain, sim.flags);
    minimap.refreshTerrain(sim.heights, sim.terrain, sim.flags);
  };

  // ---------------------------------------------------------------- ghost preview (FL-031) + juice (FL-036)
  const ghost = new TerraformGhost(scene, BRUSH_RADIUS);
  const juice = new TerraformJuice(scene, biomeId);
  const replayStore = new ReplayStore();
  let replayAutoSaved = false;
  let multiplayerPanelRef: MultiplayerPanel | null = null;
  const refreshRecentReplays = (): void => {
    void replayStore
      .list()
      .then((items) => multiplayerPanelRef?.setRecentReplays(items))
      .catch(() => {});
  };

  sim.onEvents = (events) => {
    for (const ev of events) {
      if (ev.type === "power") {
        gameSfx.play("telegraphWarning");
        continue;
      }
      if (ev.type === "disaster") {
        if (ev.phase === "warning") gameSfx.play("telegraphWarning");
        continue;
      }
      if (ev.type === "matchEnd") {
        const myTeam = sim.matchState?.players.find((p) => p.slot === localPlayer)?.team ?? 0;
        gameSfx.play(ev.winnerTeam === myTeam ? "victory" : "defeat");
        if (!isReplay && !isBench && !replayAutoSaved) {
          replayAutoSaved = true;
          void sim
            .exportReplay()
            .then((data) => {
              const name = `${mapId}-${matchMode}-seed-${data.seed}`;
              const json = serializeClientReplay(data, name);
              const nowMs = Date.now();
              return replayStore.save({
                id: `local-${nowMs}-${data.seed}`,
                name,
                savedAtMs: nowMs,
                mapId,
                mode: matchMode,
                ticks: data.ticks,
                seed: data.seed,
                bytes: json.length,
                json,
              });
            })
            .then(() => refreshRecentReplays())
            .catch(() => {});
        }
        continue;
      }
      if (ev.type !== "terraform") continue;
      const wx = (ev.cx + 0.5) * CELL_SIZE;
      const wz = (ev.cy + 0.5) * CELL_SIZE;
      const wy = groundAt(wx, wz);
      if (ev.ok || ev.player === localPlayer) juice.onTerraform(wx, wy, wz, ev.radius, ev.delta, ev.ok);
      if (ev.player === localPlayer) {
        sfx.play(sfxKindForEvent(ev.ok, ev.delta));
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
  sim.onMatchState = (state) => {
    syncPlayerTeams(state);
    for (const hub of state.hubs) {
      if (hub.owner !== localPlayer) continue;
      for (const sock of hub.sockets) {
        if (sock.entityId === NO_ENTITY) continue;
        const prev = prevBuildingState.get(sock.entityId);
        if (prev === undefined && sock.buildLeft > 0) gameSfx.play("buildStart");
        else if (prev !== undefined && prev > 0 && sock.buildLeft === 0) gameSfx.play("buildComplete");
        prevBuildingState.set(sock.entityId, sock.buildLeft);
      }
    }
    for (const cp of state.controlPoints) {
      const prev = prevCpOwner[cp.index];
      if (prev !== undefined && prev !== cp.ownerTeam && cp.ownerTeam !== 255) {
        gameSfx.play("cpCapture");
      }
      prevCpOwner[cp.index] = cp.ownerTeam;
    }
  };

  // ---------------------------------------------------------------- settings, multiplayer, disaster banner, replay bar & match HUD
  let armedPowerSlot: number | null = null;
  let matchHudRef: MatchHud | null = null;
  let pendingOnlineLaunch: {
    matchId: string;
    relayUrl: string;
    token: string;
    mode?: string;
    mapId?: string;
  } | null = null;
  let activeQueueId: string | null = null;
  let queuePollTimer: ReturnType<typeof setInterval> | null = null;
  let desyncTick: number | null = null;
  let desyncHashes: { playerId: number; hash: number }[] = [];

  const stopQueuePolling = () => {
    if (queuePollTimer !== null) {
      clearInterval(queuePollTimer);
      queuePollTimer = null;
    }
  };

  const resolveOnlineMap = (mode: "1v1" | "2v2"): string => {
    if (mode === "2v2" && (mapId === "sunlit-canyon" || mapId === "crystal-marsh")) {
      return "snow-ridge";
    }
    return mapId;
  };

  const navigateToOnlineMatch = (
    matchId: string,
    relayUrl: string,
    token: string,
    overrideMapId?: string,
    overrideMode?: string,
  ) => {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.delete("replay");
    nextUrl.searchParams.delete("replayId");
    nextUrl.searchParams.delete("spectate");
    nextUrl.searchParams.delete("t");
    nextUrl.searchParams.set("match", matchId);
    nextUrl.searchParams.set("relay", relayUrl);
    if (token) nextUrl.searchParams.set("token", token);
    else nextUrl.searchParams.delete("token");
    nextUrl.searchParams.set("api", opts.apiUrl ?? "http://localhost:8081");
    nextUrl.searchParams.set("map", overrideMapId ?? mapId);
    if (overrideMode) nextUrl.searchParams.set("mode", overrideMode);
    nextUrl.searchParams.set("leader", leaderId);
    nextUrl.searchParams.set("disasters", disastersMode);
    location.href = nextUrl.toString();
  };

  const disasterBanner = new DisasterBanner();
  const multiplayerPanel = new MultiplayerPanel({
    defaultRelayUrl: "ws://localhost:8080/ws",
    onUiClick: () => gameSfx.play("uiClick"),
    onCreateMatch: (mode) => {
      void (async () => {
        try {
          await apiClient.ensureGuest();
          const chosenMap = resolveOnlineMap(mode);
          const m = await apiClient.createMatch({
            mapId: chosenMap,
            mode,
            maxPlayers: mode === "2v2" ? 4 : 2,
            simVersion: info.simVersion,
            contentVersion: info.contentVersion,
          });
          pendingOnlineLaunch = {
            matchId: m.matchId,
            relayUrl: m.relayUrl,
            token: m.ticket,
            mode,
            mapId: chosenMap,
          };
          const shareUrl = m.joinCode ? `${location.origin}${location.pathname}?join=${m.joinCode}` : undefined;
          multiplayerPanel.setLobbyState({
            joinCode: m.joinCode ?? null,
            shareUrl: shareUrl ?? null,
            canLaunch: true,
            message: `${mode} lobby created. Share code and launch.`,
          });
        } catch (err) {
          multiplayerPanel.setLobbyState({
            message: err instanceof Error ? err.message : "Failed to create lobby",
            messageIsError: true,
          });
        }
      })();
    },
    onJoinMatch: (code) => {
      void (async () => {
        try {
          await apiClient.ensureGuest();
          const m = await apiClient.joinMatch(code, {
            simVersion: info.simVersion,
            contentVersion: info.contentVersion,
          });
          navigateToOnlineMatch(m.matchId, m.relayUrl, m.ticket, m.mapId, m.mode);
        } catch (err) {
          multiplayerPanel.setLobbyState({
            message: err instanceof Error ? err.message : "Failed to join lobby",
            messageIsError: true,
          });
        }
      })();
    },
    onQuickPlay: (mode) => {
      void (async () => {
        try {
          stopQueuePolling();
          await apiClient.ensureGuest();
          const chosenMap = resolveOnlineMap(mode);
          const ticket = await apiClient.enterQueue({
            mode,
            mapId: chosenMap,
            simVersion: info.simVersion,
            contentVersion: info.contentVersion,
          });
          if (ticket.status === "matched" && ticket.matchId && ticket.relayUrl && ticket.ticket) {
            navigateToOnlineMatch(
              ticket.matchId,
              ticket.relayUrl,
              ticket.ticket,
              ticket.mapId ?? chosenMap,
              ticket.mode ?? mode,
            );
            return;
          }
          if (ticket.queueId) {
            activeQueueId = ticket.queueId;
            multiplayerPanel.setLobbyState({ queuing: true, queueText: `Searching for ${mode} match…` });
            queuePollTimer = setInterval(() => {
              if (!activeQueueId) return;
              void apiClient
                .pollQueue(activeQueueId)
                .then((res) => {
                  if (res.status === "matched" && res.matchId && res.relayUrl && res.ticket) {
                    stopQueuePolling();
                    activeQueueId = null;
                    navigateToOnlineMatch(
                      res.matchId,
                      res.relayUrl,
                      res.ticket,
                      res.mapId ?? chosenMap,
                      res.mode ?? mode,
                    );
                  }
                })
                .catch(() => {});
            }, 1500);
          }
        } catch (err) {
          multiplayerPanel.setLobbyState({
            queuing: false,
            message: err instanceof Error ? err.message : "Queue failed",
            messageIsError: true,
          });
        }
      })();
    },
    onCancelQuickPlay: () => {
      stopQueuePolling();
      if (activeQueueId) {
        const qid = activeQueueId;
        activeQueueId = null;
        void apiClient.leaveQueue(qid).catch(() => {});
      }
      multiplayerPanel.setLobbyState({ queuing: false, message: "Queue cancelled." });
    },
    onLaunchMatch: () => {
      if (pendingOnlineLaunch) {
        navigateToOnlineMatch(
          pendingOnlineLaunch.matchId,
          pendingOnlineLaunch.relayUrl,
          pendingOnlineLaunch.token,
          pendingOnlineLaunch.mapId,
          pendingOnlineLaunch.mode,
        );
      }
    },
    onConnectDirect: (relayUrl, matchId) => {
      navigateToOnlineMatch(matchId, relayUrl, "");
    },
    onSpectateMatch: (relayUrl, matchId) => {
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.delete("replay");
      nextUrl.searchParams.delete("replayId");
      nextUrl.searchParams.delete("token");
      nextUrl.searchParams.delete("t");
      nextUrl.searchParams.set("match", matchId);
      nextUrl.searchParams.set("relay", relayUrl);
      nextUrl.searchParams.set("spectate", "1");
      nextUrl.searchParams.set("map", mapId);
      nextUrl.searchParams.set("api", opts.apiUrl ?? "http://localhost:8081");
      location.href = nextUrl.toString();
    },
    onPlayLocalReplay: (id) => {
      void replayStore.get(id).then((rec) => {
        if (!rec) return;
        try {
          sessionStorage.setItem(REPLAY_STORAGE_KEY, rec.json);
        } catch {
          return;
        }
        const nextUrl = new URL(location.href);
        nextUrl.searchParams.delete("replayId");
        nextUrl.searchParams.delete("match");
        nextUrl.searchParams.delete("token");
        nextUrl.searchParams.delete("spectate");
        nextUrl.searchParams.delete("t");
        nextUrl.searchParams.set("replay", "1");
        location.href = nextUrl.toString();
      });
    },
    onQuickPing: (kind) => {
      if (!isSpectator) relay?.sendQuickPing(kind, Math.round(rts.targetX), Math.round(rts.targetZ));
    },
    onDownloadDesyncReport: () => {
      if (desyncTick === null) return;
      const report = buildDesyncReport({
        matchId: opts.matchId ?? "unknown",
        tick: desyncTick,
        playerId: localPlayer,
        simVersion: info.simVersion,
        contentVersion: info.contentVersion,
        seed: opts.welcome?.descriptor.seed ?? 0,
        hashes: desyncHashes,
      });
      void apiClient.submitDesync(report).catch(() => {});
      downloadReplayJson(
        `faultline-desync-${opts.matchId ?? "match"}-${desyncTick}.json`,
        JSON.stringify(report, null, 2),
      );
    },
  });
  multiplayerPanelRef = multiplayerPanel;
  refreshRecentReplays();

  if (relay) {
    const handleSnapshotRequest = () => {
      if (isSpectator) return;
      void sim.captureState().then((s) => relay.sendSnapshot(s.tick, s.hash, s.snapshot));
    };
    const handleResume = (snapBytes: Uint8Array, bufferedTurns: TurnPacket[]) => {
      void sim
        .restoreState(
          snapBytes,
          bufferedTurns.map((t) => ({ tick: t.tick, commands: t.commands })),
        )
        .then((r) => {
          if (!isSpectator) relay.sendCaughtUp(r.tick, r.hash);
        });
    };
    relay.setHandlers({
      onTurn: (turn) => sim.turn(turn.tick, turn.commands),
      onInputDelay: (msg) => sim.setInputDelay(msg.ticks),
      onDesync: (msg) => {
        desyncTick = msg.tick;
        desyncHashes = msg.hashes;
      },
      onQuickPing: (msg) => {
        multiplayerPanel.showQuickPingToast({ playerId: msg.playerId, kind: msg.kind, x: msg.x, y: msg.y });
      },
      onSnapshotRequest: handleSnapshotRequest,
      onResume: handleResume,
    });
    if (!isSpectator) {
      sim.onHash = (tick, hash) => relay.sendHash(tick, hash);
    }
    sim.onHeartbeat = () => {
      relay.sendHeartbeat();
    };
    const early = opts.earlyRelayEvents;
    if (early) {
      if (early.desync) {
        desyncTick = early.desync.tick;
        desyncHashes = early.desync.hashes;
        early.desync = null;
      }
      for (const ping of early.quickPings.splice(0)) {
        multiplayerPanel.showQuickPingToast({ playerId: ping.playerId, kind: ping.kind, x: ping.x, y: ping.y });
      }
      if (early.snapshotRequests.length > 0) {
        early.snapshotRequests.length = 0;
        handleSnapshotRequest();
      }
      if (early.resume) {
        const res = early.resume;
        early.resume = null;
        handleResume(res.snapshotBytes, res.bufferedTurns);
      }
    }
  }

  const settingsPanel = new SettingsPanel({
    initialSettings: settings,
    initialKeybinds: keybinds,
    onSettingsChange: (next) => {
      settings = next;
      saveClientSettings(next);
      units.setTeamPalette(next.teamPalette);
      minimap.setTeamPalette(next.teamPalette);
      matchHudRef?.setTeamPalette(next.teamPalette);
      gameSfx.setLevels({
        masterVolume: next.masterVolume,
        sfxVolume: next.sfxVolume,
        muted: next.muted,
      });
      sfx.muted = next.muted;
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
    onSetGameSpeed: !relay && !isReplay && !isSpectator ? (speed) => sim.setSpeed(speed) : undefined,
    onTogglePause: !relay && !isReplay && !isSpectator ? (paused) => sim.setRunning(!paused) : undefined,
    onCommand: (cmd) => {
      sim.send([cmd]);
      gameSfx.play("uiClick");
      if (cmd.kind === CommandKind.Build) tutorial.complete("build");
      else if (cmd.kind === CommandKind.Train) tutorial.complete("train");
    },
    onArmPower: (slot, targeting) => {
      if (isSpectator) return;
      gameSfx.play("uiClick");
      if (targeting === "global" || targeting === "self") {
        sim.send([
          {
            kind: CommandKind.CastPower,
            player: localPlayer,
            slot,
            cx: Math.floor(info.width / 2),
            cy: Math.floor(info.height / 2),
            cx2: 0,
            cy2: 0,
          },
        ]);
        gameSfx.play("powerCast");
        tutorial.complete("power");
        armedPowerSlot = null;
        matchHud.setActivePowerSlot(null);
      } else {
        armedPowerSlot = armedPowerSlot === slot ? null : slot;
        matchHud.setActivePowerSlot(armedPowerSlot);
        if (armedPowerSlot !== null) input.terraformMode = "off";
      }
    },
    onSetTerraform: (mode) => {
      if (isSpectator) return;
      gameSfx.play("uiClick");
      input.terraformMode = mode;
      if (mode !== "off") {
        armedPowerSlot = null;
        matchHud.setActivePowerSlot(null);
      }
    },
    getTerraformMode: () => input.terraformMode,
    onNewMatch: (next) => {
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.delete("replay");
      nextUrl.searchParams.delete("replayId");
      nextUrl.searchParams.delete("match");
      nextUrl.searchParams.delete("token");
      nextUrl.searchParams.delete("spectate");
      nextUrl.searchParams.delete("t");
      nextUrl.searchParams.set("mode", next.mode);
      nextUrl.searchParams.set("map", next.map);
      nextUrl.searchParams.set("leader", next.leader);
      nextUrl.searchParams.set("ai", next.ai);
      nextUrl.searchParams.set("disasters", next.disasters);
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
      void sim.exportReplay().then((data) => {
        const json = serializeClientReplay(data, `${mapId}-seed-${data.seed}`);
        downloadReplayJson(`faultline-${mapId}-${data.seed}.json`, json);
      });
    },
    onLoadReplayFile: (file) => {
      gameSfx.play("uiClick");
      void file.text().then((text) => {
        try {
          parseClientReplay(text);
          sessionStorage.setItem(REPLAY_STORAGE_KEY, text);
          const nextUrl = new URL(location.href);
          nextUrl.searchParams.delete("replayId");
          nextUrl.searchParams.delete("match");
          nextUrl.searchParams.delete("token");
          nextUrl.searchParams.delete("spectate");
          nextUrl.searchParams.delete("t");
          nextUrl.searchParams.set("replay", "1");
          location.href = nextUrl.toString();
        } catch (err) {
          console.warn("Invalid replay file:", err);
        }
      });
    },
  });
  matchHudRef = matchHud;

  const replayBar = opts.replayDoc
    ? new ReplayBar({
        totalTicks: opts.replayDoc.ticks,
        onTogglePlay: (playing) => sim.setRunning(playing),
        onSpeedChange: (speed) => sim.setSpeed(speed),
        onSeek: (targetTick) => {
          void sim.seekReplay(targetTick);
        },
        onShareReplay: async () => {
          try {
            const json = JSON.stringify(opts.replayDoc, null, 2);
            const res = await apiClient.uploadReplay(json, "application/json");
            const shareUrl = `${location.origin}${location.pathname}?replayId=${encodeURIComponent(res.id)}&t=${sim.cur[0] ?? 0}&api=${encodeURIComponent(opts.apiUrl ?? "http://localhost:8081")}`;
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
            relay?.close();
            const nextUrl = new URL(location.href);
            nextUrl.searchParams.delete("match");
            nextUrl.searchParams.delete("relay");
            nextUrl.searchParams.delete("token");
            nextUrl.searchParams.delete("spectate");
            location.href = nextUrl.toString();
          },
        })
      : null;

  // ---------------------------------------------------------------- pointer picking + power cast
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  let hoverCell: [number, number] | null = null;
  let cursorX = 0;
  let cursorY = 0;
  const pick = (clientX: number, clientY: number): [number, number] | null => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(chunkMeshes, false)[0];
    if (!hit?.face) return null;
    const p = hit.point.clone().addScaledVector(hit.face.normal, -0.05);
    const x = Math.floor(p.x / CELL_SIZE);
    const y = Math.floor(p.z / CELL_SIZE);
    if (x < 0 || y < 0 || x >= info.width || y >= info.height) return null;
    return [x, y];
  };
  canvas.addEventListener("pointermove", (e) => {
    cursorX = e.clientX;
    cursorY = e.clientY;
    hoverCell = pick(e.clientX, e.clientY);
  });
  canvas.addEventListener("pointerleave", () => {
    hoverCell = null;
  });
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (isSpectator || armedPowerSlot === null) return;
      if (e.button === 2) {
        armedPowerSlot = null;
        matchHud.setActivePowerSlot(null);
        return;
      }
      if (e.button === 0) {
        const cell = pick(e.clientX, e.clientY);
        if (cell) {
          e.stopPropagation();
          sim.send([
            {
              kind: CommandKind.CastPower,
              player: localPlayer,
              slot: armedPowerSlot,
              cx: cell[0],
              cy: cell[1],
              cx2: Math.min(info.width - 1, cell[0] + 6),
              cy2: cell[1],
            },
          ]);
          gameSfx.play("powerCast");
          tutorial.complete("power");
        }
        armedPowerSlot = null;
        matchHud.setActivePowerSlot(null);
      }
    },
    { capture: true },
  );
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && armedPowerSlot !== null) {
      armedPowerSlot = null;
      matchHud.setActivePowerSlot(null);
    }
  });

  const rawSeed = Number.parseInt(params.get("seed") ?? "", 10);
  const badge = new PlaytestBadge({
    meta: resolveBuildMeta(import.meta.env),
    backend,
    transport: sim.transport,
    seed: Number.isFinite(rawSeed) ? rawSeed >>> 0 : undefined,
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
      sfx,
      gameSfx,
      perf,
      perfHud,
      telemetry,
      units,
      healthBars,
      combatVfx,
      matchHud,
      minimap,
      settingsPanel,
      multiplayerPanel,
      disasterBanner,
      tutorial,
      replayBar,
    };

  window.addEventListener("resize", () => {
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
  let frameMs = 0;
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    const intervalMs = now - last;
    const dt = Math.min(0.1, intervalMs / 1000);
    last = now;
    fpsFrames++;
    fpsTime += dt;
    if (fpsTime >= 0.5) {
      fps = Math.round(fpsFrames / fpsTime);
      fpsFrames = 0;
      fpsTime = 0;
    }
    const t0 = performance.now();
    rts.update(dt);
    input.update(dt);

    // Interpolate between the last two sim ticks; remesh dirty terrain within budget.
    const cur = sim.cur;
    if (history.push(cur)) tickClock.onSnapshot(cur[0], sim.curTime);
    const pair = history.sample(tickClock.renderTick(now));
    interp.update(pair.from, pair.to, pair.alpha);
    units.update(pair.to, interp, groundAt);
    healthBars.update(pair.to, interp, groundAt, input.selection, camera.quaternion);
    combatVfx.update(dt, pair.to, interp, groundAt, sim.matchState, settings.teamPalette);
    terrain.update(now);

    // Throttled combat audio cue when any unit is actively firing.
    const count = pair.to[1] ?? 0;
    for (let i = 0; i < count; i++) {
      const flags = pair.to[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Flags] ?? 0;
      if (flags & SnapEntityFlag.Engaged) {
        gameSfx.play("shot", now);
        break;
      }
    }

    if (!isSpectator && hoverCell && input.terraformActive) {
      previewer.syncSnapshot(cur);
      const [hx, hy] = hoverCell;
      const preview = previewer.preview(hx, hy, BRUSH_RADIUS, input.terraformDelta, localPlayer, true, playerTeams);
      ghost.show(hx, hy, input.terraformDelta, preview, sim.heights, info.width, info.height, cursorX, cursorY);
    } else {
      ghost.hide();
    }

    juice.update(dt, groundAt);
    matchHud.update(sim.matchState, now);
    disasterBanner.update(sim.matchState?.activeDisaster ?? null);
    if (relay) {
      const aiTakeoverPlayers = (sim.matchState?.players ?? []).filter((p) => p.aiControlled).map((p) => p.slot);
      multiplayerPanel.setNetworkStatus({
        inMultiplayer: true,
        connectionState: relay.state,
        rttMs: relay.lastRttMs,
        inputDelayTicks: sim.inputDelayTicks,
        stalled: relay.checkStall(now),
        aiTakeoverPlayers,
        desyncTick,
        spectating: isSpectator,
      });
    }
    replayBar?.update(cur[0] ?? 0);
    minimap.render(pair.to, sim.matchState, rts.targetX, rts.targetZ, 36, now);

    renderer.render(scene, camera);
    const cpuMs = performance.now() - t0;
    frameMs = frameMs * 0.9 + cpuMs * 0.1;
    perf.record({
      frameMs: cpuMs,
      intervalMs,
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
      const s = perf.summary();
      telemetry.recordPerf({
        fpsP50: s.fpsP50,
        frameP95Ms: s.frameP95Ms,
        simTickP95Ms: s.simTickP95Ms,
        remeshP95Ms: s.remeshP95Ms,
        entities: s.entities,
        longTasks: s.longTasks,
      });
    }

    if (showDebugHud) {
      const supply = Math.floor((cur[4 + localPlayer] ?? 0) / 65536);
      hud.textContent =
        `${backend} · ${sim.transport} · ${mapId}\n` +
        `FPS ${fps}  frame ${frameMs.toFixed(1)} ms\n` +
        `tick ${cur[0]}  step ${sim.lastStepMs.toFixed(2)} ms\n` +
        `supply ${supply}  entities ${cur[1]}\n` +
        `draws ${renderer.info.render.drawCalls} (units ${units.drawCalls})  remesh ${terrain.stats.ms.toFixed(2)} ms\n` +
        `selected ${input.selection.size}  select ${input.lastSelectMs.toFixed(3)} ms  [F3 perf]` +
        (input.terraformActive ? `\nbrush: ${input.terraformMode}` : "") +
        (armedPowerSlot !== null ? `\npower slot ${armedPowerSlot + 1}: click target` : "");
    }
  });

  return { backend };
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
