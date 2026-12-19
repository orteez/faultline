/**
 * Lazy-loaded game view (three.js). Kept out of the boot chunk so the shell paints
 * and the sim worker starts generating the map while three downloads.
 */
import { BIOMES, type BiomeId } from "@faultline/art-tokens";
import { CommandKind } from "@faultline/protocol";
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
import type { SimClient, WorldInfo } from "./sim-client.ts";
import { TelemetryLogger } from "./telemetry/telemetry.ts";
import { CELL_SIZE, LEVEL_HEIGHT, makeTerrainPalette, type TerrainView } from "./terrain-mesh.ts";
import { MatchHud } from "./ui/match-hud.ts";
import { Minimap } from "./ui/minimap.ts";
import { PlaytestBadge, resolveBuildMeta } from "./ui/playtest-badge.ts";
import { loadClientSettings, SettingsPanel, saveClientSettings } from "./ui/settings-panel.ts";
import { TutorialGuide } from "./ui/tutorial.ts";

const BRUSH_RADIUS = 1;

export interface StartGameOptions {
  bootStartMs?: number;
  biome?: BiomeId;
  mapId?: string;
  leaderId?: string;
  aiBot?: string;
  replayDoc?: ClientReplayDoc;
  isBench?: boolean;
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
  const aiBot = opts.aiBot ?? "terraformer";
  const isReplay = Boolean(opts.replayDoc);
  const isBench = opts.isBench === true;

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
  const startHub = findHub(sim, localPlayer);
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
  sim.onEvents = (events) => {
    for (const ev of events) {
      if (ev.type === "power") {
        gameSfx.play("telegraphWarning");
        continue;
      }
      if (ev.type === "matchEnd") {
        const myTeam = sim.matchState?.players.find((p) => p.slot === localPlayer)?.team ?? 0;
        gameSfx.play(ev.winnerTeam === myTeam ? "victory" : "defeat");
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

  // ---------------------------------------------------------------- settings, replay bar & match HUD
  let armedPowerSlot: number | null = null;
  let matchHudRef: MatchHud | null = null;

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
    initialTeamPalette: settings.teamPalette,
    onCommand: (cmd) => {
      sim.send([cmd]);
      gameSfx.play("uiClick");
      if (cmd.kind === CommandKind.Build) tutorial.complete("build");
      else if (cmd.kind === CommandKind.Train) tutorial.complete("train");
    },
    onArmPower: (slot, targeting) => {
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
      nextUrl.searchParams.set("map", next.map);
      nextUrl.searchParams.set("leader", next.leader);
      nextUrl.searchParams.set("ai", next.ai);
      nextUrl.searchParams.set("seed", String(Math.floor(Math.random() * 1_000_000)));
      location.href = nextUrl.toString();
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
        onExit: () => {
          const nextUrl = new URL(location.href);
          nextUrl.searchParams.delete("replay");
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
      if (armedPowerSlot === null) return;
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

    if (hoverCell && input.terraformActive) {
      previewer.syncSnapshot(cur);
      const [hx, hy] = hoverCell;
      const preview = previewer.preview(hx, hy, BRUSH_RADIUS, input.terraformDelta, localPlayer, true);
      ghost.show(hx, hy, input.terraformDelta, preview, sim.heights, info.width, info.height, cursorX, cursorY);
    } else {
      ghost.hide();
    }

    juice.update(dt, groundAt);
    matchHud.update(sim.matchState, now);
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
