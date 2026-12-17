/**
 * Lazy-loaded game view (three.js). Kept out of the boot chunk so the shell paints
 * and the sim worker starts generating the map while three downloads.
 */
import { CHUNK, EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField, TICK_MS } from "@faultline/sim";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  MeshBasicNodeMaterial,
  MeshToonNodeMaterial,
  Object3D,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  WebGPURenderer,
} from "three/webgpu";
import { RtsCamera } from "./camera.ts";
import { InputController } from "./input/controller.ts";
import type { SimClient, WorldInfo } from "./sim-client.ts";
import { buildChunkGeometry, CELL_SIZE, LEVEL_HEIGHT, type TerrainView } from "./terrain-mesh.ts";

/** Colour-blind-safe team palette (Okabe–Ito based). */
const TEAM_COLORS = [0x0072b2, 0xe69f00, 0x009e73, 0xcc79a7, 0x56b4e9, 0xd55e00, 0xf0e442, 0xffffff];
const MAX_INSTANCES = 4096;
const BRUSH_RADIUS = 1;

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
): Promise<GameHandle> {
  const { renderer, backend } = await createRenderer(canvas);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  const worldW = info.width * CELL_SIZE;
  const worldH = info.height * CELL_SIZE;

  const scene = new Scene();
  scene.background = new Color(0x9fd4ff);
  scene.fog = new Fog(0x9fd4ff, 260, 620);
  scene.add(new HemisphereLight(0xdff2ff, 0x6a5a48, 0.9));
  const sun = new DirectionalLight(0xfff2dc, 1.9);
  sun.position.set(-80, 160, 60);
  scene.add(sun);

  const camera = new PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.5, 2000);
  const rts = new RtsCamera(camera, canvas, worldW, worldH);
  const startHub = findHub(sim, localPlayer);
  if (startHub) {
    rts.targetX = startHub[0];
    rts.targetZ = startHub[1];
  }

  // ---------------------------------------------------------------- terrain
  const terrainMat = new MeshToonNodeMaterial({ vertexColors: true });
  const view: TerrainView = {
    width: info.width,
    height: info.height,
    heights: sim.heights,
    baseHeights: sim.baseHeights,
    terrain: sim.terrain,
    flags: sim.flags,
  };
  const chunkMeshes: Mesh[] = [];
  const buildChunk = (ch: number) => {
    const cx = ch % info.chunksX;
    const cy = Math.floor(ch / info.chunksX);
    const g = buildChunkGeometry(view, cx, cy, CHUNK);
    const geo = new BufferGeometry();
    geo.setAttribute("position", new BufferAttribute(g.positions, 3));
    geo.setAttribute("normal", new BufferAttribute(g.normals, 3));
    geo.setAttribute("color", new BufferAttribute(g.colors, 3));
    geo.setIndex(new BufferAttribute(g.indices, 1));
    geo.computeBoundingSphere();
    const old = chunkMeshes[ch];
    if (old) {
      old.geometry.dispose();
      old.geometry = geo;
    } else {
      const mesh = new Mesh(geo, terrainMat);
      mesh.userData.chunk = ch;
      chunkMeshes[ch] = mesh;
      scene.add(mesh);
    }
  };
  for (let ch = 0; ch < info.chunksX * info.chunksY; ch++) buildChunk(ch);
  sim.onTerrain = (chunks) => {
    // Rebuild touched chunks plus their neighbours (cliff walls face across borders).
    const set = new Set<number>();
    for (const ch of chunks) {
      const cx = ch % info.chunksX;
      const cy = Math.floor(ch / info.chunksX);
      for (const [dx, dy] of [
        [0, 0],
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx >= 0 && ny >= 0 && nx < info.chunksX && ny < info.chunksY) set.add(ny * info.chunksX + nx);
      }
    }
    for (const ch of set) buildChunk(ch);
  };

  // ---------------------------------------------------------------- units
  const unitMat = new MeshToonNodeMaterial();
  const unitMeshes = new Map<number, InstancedMesh>();
  const shapes: [number, BoxGeometry][] = [
    [EntityType.Unit, new BoxGeometry(1.1, 1.4, 1.1)],
    [EntityType.Dozer, new BoxGeometry(2.0, 1.2, 2.6)],
    [EntityType.Hub, new BoxGeometry(6, 3.5, 6)],
  ];
  for (const [type, geo] of shapes) {
    const m = new InstancedMesh(geo, unitMat, MAX_INSTANCES);
    m.count = 0;
    m.frustumCulled = false;
    unitMeshes.set(type, m);
    scene.add(m);
  }
  const prevIndex = new Int32Array(MAX_INSTANCES).fill(-1);
  const dummy = new Object3D();
  const tmpColor = new Color();

  // ---------------------------------------------------------------- brush + feedback
  const brushSize = (BRUSH_RADIUS * 2 + 1) * CELL_SIZE;
  const brush = new Mesh(
    new BoxGeometry(brushSize, 0.3, brushSize),
    new MeshBasicNodeMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, depthWrite: false }),
  );
  brush.visible = false;
  scene.add(brush);
  const flashes: { mesh: Mesh; age: number; mat: MeshBasicNodeMaterial }[] = [];
  const flash = (cx: number, cy: number, ok: boolean) => {
    const mat = new MeshBasicNodeMaterial({
      color: ok ? 0xfff1c1 : 0xff2a2a,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
    });
    const mesh = new Mesh(new BoxGeometry(brushSize + 0.2, ok ? 0.4 : 2.5, brushSize + 0.2), mat);
    mesh.position.set(
      (cx + 0.5) * CELL_SIZE,
      sim.heights[cy * info.width + cx] * LEVEL_HEIGHT + 0.3,
      (cy + 0.5) * CELL_SIZE,
    );
    scene.add(mesh);
    flashes.push({ mesh, age: 0, mat });
  };
  sim.onEvents = (events) => {
    for (const ev of events) if (ev.type === "terraform" && ev.player === localPlayer) flash(ev.cx, ev.cy, ev.ok);
  };

  // ---------------------------------------------------------------- input
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  let hoverCell: [number, number] | null = null;
  const pick = (clientX: number, clientY: number): [number, number] | null => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(chunkMeshes, false)[0];
    if (!hit?.face) return null;
    // Nudge into the cell we hit (walls lie exactly on cell borders).
    const p = hit.point.clone().addScaledVector(hit.face.normal, -0.05);
    const x = Math.floor(p.x / CELL_SIZE);
    const y = Math.floor(p.z / CELL_SIZE);
    if (x < 0 || y < 0 || x >= info.width || y >= info.height) return null;
    return [x, y];
  };
  canvas.addEventListener("pointermove", (e) => {
    hoverCell = pick(e.clientX, e.clientY);
  });
  // Selection, control groups, orders and the terraform brush (FL-030): see input/controller.ts.
  const input = new InputController({ canvas, camera, rts, sim, info, localPlayer, scene });
  if (import.meta.env.DEV || new URLSearchParams(location.search).has("debug"))
    (globalThis as { __faultline?: unknown }).__faultline = { input, rts, sim, camera };
  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  });
  document.addEventListener("visibilitychange", () => {
    // Single-player: pause the sim with the tab. (Lockstep keeps running; ADR 0004.)
    sim.setRunning(document.visibilityState === "visible");
  });

  // ---------------------------------------------------------------- frame loop
  let last = performance.now();
  let fpsFrames = 0;
  let fpsTime = 0;
  let fps = 0;
  let frameMs = 0;
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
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

    // Interpolate between the last two sim ticks.
    const alpha = Math.min(1, (now - sim.curTime) / TICK_MS);
    const prev = sim.prev;
    const cur = sim.cur;
    prevIndex.fill(-1);
    for (let i = 0; i < prev[1]; i++) prevIndex[prev[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE]] = i;
    for (const m of unitMeshes.values()) m.count = 0;
    for (let i = 0; i < cur[1]; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const id = cur[o + SnapField.Id];
      const mesh = unitMeshes.get(cur[o + SnapField.Type]);
      if (!mesh) continue;
      let x = cur[o + SnapField.X] / 65536;
      let z = cur[o + SnapField.Y] / 65536;
      const pi = prevIndex[id];
      if (pi >= 0) {
        const po = SNAPSHOT_HEADER + pi * SNAPSHOT_STRIDE;
        x = prev[po + SnapField.X] / 65536 + (x - prev[po + SnapField.X] / 65536) * alpha;
        z = prev[po + SnapField.Y] / 65536 + (z - prev[po + SnapField.Y] / 65536) * alpha;
      }
      const cx = Math.min(info.width - 1, Math.max(0, Math.floor(x / CELL_SIZE)));
      const cz = Math.min(info.height - 1, Math.max(0, Math.floor(z / CELL_SIZE)));
      const ground = sim.heights[cz * info.width + cx] * LEVEL_HEIGHT;
      const geo = mesh.geometry as BoxGeometry;
      dummy.position.set(x, ground + geo.parameters.height / 2, z);
      dummy.updateMatrix();
      const n = mesh.count++;
      mesh.setMatrixAt(n, dummy.matrix);
      mesh.setColorAt(n, tmpColor.setHex(TEAM_COLORS[cur[o + SnapField.Owner] % TEAM_COLORS.length]));
    }
    for (const m of unitMeshes.values()) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }

    if (hoverCell && input.terraformDelta !== 0) {
      const [hx, hy] = hoverCell;
      brush.visible = true;
      brush.position.set(
        (hx + 0.5) * CELL_SIZE,
        sim.heights[hy * info.width + hx] * LEVEL_HEIGHT + 0.2,
        (hy + 0.5) * CELL_SIZE,
      );
    } else brush.visible = false;

    for (let i = flashes.length - 1; i >= 0; i--) {
      const f = flashes[i];
      f.age += dt;
      f.mat.opacity = Math.max(0, 0.65 * (1 - f.age / 0.5));
      if (f.age >= 0.5) {
        scene.remove(f.mesh);
        f.mesh.geometry.dispose();
        f.mat.dispose();
        flashes.splice(i, 1);
      }
    }

    renderer.render(scene, camera);
    frameMs = frameMs * 0.9 + (performance.now() - t0) * 0.1;
    const supply = Math.floor(cur[4 + localPlayer] / 65536);
    hud.textContent =
      `${backend} · ${sim.transport}\n` +
      `FPS ${fps}  frame ${frameMs.toFixed(1)} ms\n` +
      `tick ${cur[0]}  step ${sim.lastStepMs.toFixed(2)} ms\n` +
      `supply ${supply}  entities ${cur[1]}\n` +
      `selected ${input.selection.size}  select ${input.lastSelectMs.toFixed(3)} ms` +
      (input.terraformDelta !== 0 ? `\nbrush: ${input.terraformDelta > 0 ? "raise" : "lower"}` : "");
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
