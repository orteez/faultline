/**
 * 3D viewport (lazy-loaded with three): WebGPURenderer with WebGL2 fallback (same pattern as apps/client),
 * RTS orbit camera, chunked terrain, object markers, terrain-following brush rings (primary + symmetry ghosts),
 * ramp preview and selection highlight. The editor drives it; it owns no editing logic.
 */
import type { CellPos, FaultlineMap, MapObject } from "@faultline/map";
import {
  type BufferGeometry as BG,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DodecahedronGeometry,
  Fog,
  Group,
  HemisphereLight,
  Line,
  LineBasicNodeMaterial,
  type Material,
  Mesh,
  MeshBasicNodeMaterial,
  MeshLambertNodeMaterial,
  OctahedronGeometry,
  PerspectiveCamera,
  Scene,
  TorusGeometry,
  Vector3,
  WebGPURenderer,
} from "three/webgpu";
import { isTyping } from "../ui/dom.ts";
import { paletteFor, slotColor } from "./palette.ts";
import { CELL, LEVEL_H, pickHeightfield, surfaceY, TerrainView } from "./terrainMesh.ts";

export interface CameraState {
  tx: number; // target, world units
  tz: number;
  dist: number;
  yaw: number; // radians
  pitch: number; // radians from horizontal
}

const RING_SEGMENTS = 72;
const MAX_RINGS = 4;

async function createRenderer(canvas: HTMLCanvasElement): Promise<{ renderer: WebGPURenderer; backend: string }> {
  const params = new URLSearchParams(location.search);
  const wantWebGL = params.has("webgl") || !("gpu" in navigator);
  const make = async (forceWebGL: boolean): Promise<WebGPURenderer> => {
    const r = new WebGPURenderer({ canvas, antialias: true, forceWebGL, alpha: false });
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

export interface ViewportHandlers {
  /** Primary-button pointer events in cell space (null when off-terrain). Camera gestures are handled here. */
  onPointerDown(cell: { cx: number; cy: number } | null, e: PointerEvent): void;
  onPointerMove(cell: { cx: number; cy: number } | null, e: PointerEvent): void;
  onPointerUp(cell: { cx: number; cy: number } | null, e: PointerEvent): void;
  onCameraChange(): void;
}

export class Viewport {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: WebGPURenderer;
  readonly backend: string;
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(45, 1, 0.5, 4000);
  readonly terrain = new TerrainView();
  readonly cam: CameraState = { tx: 0, tz: 0, dist: 200, yaw: 0, pitch: 0.95 };
  private readonly objects = new Group();
  private readonly overlayGroup = new Group();
  private readonly rings: Line[] = [];
  private readonly ringMatPrimary = new LineBasicNodeMaterial({ color: 0xffffff, depthTest: false, transparent: true });
  private readonly ringMatGhost = new LineBasicNodeMaterial({
    color: 0x9fd8ff,
    depthTest: false,
    transparent: true,
    opacity: 0.55,
  });
  private readonly rampLine: Line;
  private readonly selRing: Line;
  private readonly hemi = new HemisphereLight(0xbfe3ff, 0x6b4a2e, 1.0);
  private readonly sun = new DirectionalLight(0xfff1d6, 2.0);
  private map: FaultlineMap | null = null;
  private handlers: ViewportHandlers | null = null;
  private keys = new Set<string>();
  private drag: { mode: "orbit" | "pan"; x: number; y: number; id: number } | null = null;
  private primaryDown = false;
  private needsRender = true;
  private lastFrame = performance.now();
  /** Space held → LMB pans (editor checks this to avoid painting). */
  spaceHeld = false;
  fps = 0;
  private frames = 0;
  private fpsT = performance.now();
  private objGeoms: BG[] = [];
  private objMats: Material[] = [];

  private constructor(canvas: HTMLCanvasElement, renderer: WebGPURenderer, backend: string) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.backend = backend;
    this.scene.add(this.hemi, this.sun, this.sun.target, this.terrain.group, this.objects, this.overlayGroup);
    for (let i = 0; i < MAX_RINGS; i++) {
      const g = new BufferGeometry();
      g.setAttribute("position", new BufferAttribute(new Float32Array((RING_SEGMENTS + 1) * 3), 3));
      const r = new Line(g, i === 0 ? this.ringMatPrimary : this.ringMatGhost);
      r.visible = false;
      r.renderOrder = 10;
      r.frustumCulled = false;
      this.rings.push(r);
      this.overlayGroup.add(r);
    }
    const rg = new BufferGeometry();
    rg.setAttribute("position", new BufferAttribute(new Float32Array(64 * 3 * 4), 3));
    this.rampLine = new Line(rg, new LineBasicNodeMaterial({ color: 0xffe08a, depthTest: false }));
    this.rampLine.visible = false;
    this.rampLine.frustumCulled = false;
    this.rampLine.renderOrder = 10;
    this.overlayGroup.add(this.rampLine);
    const sg = new BufferGeometry();
    sg.setAttribute("position", new BufferAttribute(new Float32Array((RING_SEGMENTS + 1) * 3), 3));
    this.selRing = new Line(sg, new LineBasicNodeMaterial({ color: 0xffd23a, depthTest: false }));
    this.selRing.visible = false;
    this.selRing.frustumCulled = false;
    this.selRing.renderOrder = 11;
    this.overlayGroup.add(this.selRing);
  }

  static async create(canvas: HTMLCanvasElement): Promise<Viewport> {
    const { renderer, backend } = await createRenderer(canvas);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const v = new Viewport(canvas, renderer, backend);
    v.bindInput();
    v.resize();
    new ResizeObserver(() => v.resize()).observe(canvas.parentElement ?? canvas);
    renderer.setAnimationLoop(() => v.frame());
    return v;
  }

  setHandlers(h: ViewportHandlers): void {
    this.handlers = h;
  }

  setMap(m: FaultlineMap, keepCamera = false): void {
    this.map = m;
    this.terrain.setMap(m);
    this.applyBiome();
    this.objectsChanged();
    if (!keepCamera) this.frameMap();
    this.invalidate();
  }

  applyBiome(): void {
    const m = this.map;
    if (!m) return;
    const p = paletteFor(m.meta.biome);
    this.scene.background = new Color(p.sky);
    const span = Math.max(m.width, m.height) * CELL;
    this.scene.fog = new Fog(p.fog, span * 1.2, span * 3.2);
    this.hemi.color.setHex(p.ambientSky);
    this.hemi.groundColor.setHex(p.ambientGround);
    this.sun.color.setHex(p.sun);
    this.sun.position.set((m.width * CELL) / 2 - span * 0.4, span * 0.9, (m.height * CELL) / 2 + span * 0.25);
    this.sun.target.position.set((m.width * CELL) / 2, 0, (m.height * CELL) / 2);
    this.terrain.recolorAll();
    this.invalidate();
  }

  cellsChanged(indices: Iterable<number>): void {
    this.terrain.markCells(indices);
    this.invalidate();
  }

  invalidate(): void {
    this.needsRender = true;
  }

  frameMap(): void {
    const m = this.map;
    if (!m) return;
    this.cam.tx = (m.width * CELL) / 2;
    this.cam.tz = (m.height * CELL) / 2;
    this.cam.dist = Math.max(m.width, m.height) * CELL * 1.05;
    this.cam.yaw = 0;
    this.cam.pitch = 0.95;
    this.updateCamera();
  }

  /** Centre the camera on a cell (validation "jump to"). */
  focusCell(p: CellPos, dist?: number): void {
    this.cam.tx = (p.x + 0.5) * CELL;
    this.cam.tz = (p.y + 0.5) * CELL;
    if (dist !== undefined) this.cam.dist = dist;
    this.updateCamera();
  }

  /** Continuous cell-space point the camera looks at. */
  get targetCell(): { x: number; y: number } {
    return { x: this.cam.tx / CELL, y: this.cam.tz / CELL };
  }

  /** Ground footprint of the view (4 cell-space corners) for the minimap. */
  footprint(): { x: number; y: number }[] {
    const out: { x: number; y: number }[] = [];
    const corners: [number, number][] = [
      [-1, 1],
      [1, 1],
      [1, -1],
      [-1, -1],
    ];
    const o = this.camera.position;
    for (const [nx, ny] of corners) {
      const d = new Vector3(nx, ny, 0.5).unproject(this.camera).sub(o).normalize();
      // intersect with ground plane y = 2 levels
      const planeY = 2 * LEVEL_H;
      let t = d.y < -1e-3 ? (o.y - planeY) / -d.y : 4000;
      t = Math.min(t, 4000);
      out.push({ x: (o.x + d.x * t) / CELL, y: (o.z + d.z * t) / CELL });
    }
    return out;
  }

  pick(clientX: number, clientY: number): { cx: number; cy: number } | null {
    const m = this.map;
    if (!m) return null;
    const r = this.canvas.getBoundingClientRect();
    const nx = ((clientX - r.left) / r.width) * 2 - 1;
    const ny = -((clientY - r.top) / r.height) * 2 + 1;
    const o = this.camera.position;
    const d = new Vector3(nx, ny, 0.5).unproject(this.camera).sub(o).normalize();
    const hit = pickHeightfield(m, o.x, o.y, o.z, d.x, d.y, d.z);
    return hit ? { cx: hit.cx, cy: hit.cy } : null;
  }

  /** Brush rings: one per symmetric image (index 0 = primary). radius in cells; null hides them. */
  setRings(points: { x: number; y: number }[] | null, radius: number, color = 0xffffff): void {
    const m = this.map;
    for (let i = 0; i < MAX_RINGS; i++) {
      const ring = this.rings[i];
      const p = points?.[i];
      if (!m || !p) {
        ring.visible = false;
        continue;
      }
      this.writeRing(ring, m, p.x, p.y, Math.max(0.5, radius + 0.5));
      ring.visible = true;
    }
    this.ringMatPrimary.color.setHex(color);
    this.invalidate();
  }

  setSelection(o: MapObject | null): void {
    const m = this.map;
    if (!m || !o) {
      this.selRing.visible = false;
    } else {
      const r = "radius" in o ? Math.max(1.5, o.radius) : o.kind === "startHub" ? 4 : 2;
      this.writeRing(this.selRing, m, o.pos.x + 0.5, o.pos.y + 0.5, r);
      this.selRing.visible = true;
    }
    this.invalidate();
  }

  /** Ramp preview lines from → to for each symmetric image. */
  setRampPreview(lines: { from: { x: number; y: number }; to: { x: number; y: number } }[] | null): void {
    const m = this.map;
    if (!m || !lines || lines.length === 0) {
      this.rampLine.visible = false;
      this.invalidate();
      return;
    }
    const attr = this.rampLine.geometry.getAttribute("position") as BufferAttribute;
    const a = attr.array as Float32Array;
    let n = 0;
    for (const l of lines.slice(0, 4)) {
      // draw as a polyline; consecutive lines are joined, acceptable for a preview
      for (let k = 0; k < 16; k++) {
        const t = k / 15;
        const x = l.from.x + (l.to.x - l.from.x) * t;
        const y = l.from.y + (l.to.y - l.from.y) * t;
        a[n * 3] = x * CELL;
        a[n * 3 + 1] = surfaceY(m, x, y) + 0.3;
        a[n * 3 + 2] = y * CELL;
        n++;
      }
    }
    this.rampLine.geometry.setDrawRange(0, n);
    attr.needsUpdate = true;
    this.rampLine.visible = true;
    this.invalidate();
  }

  private writeRing(ring: Line, m: FaultlineMap, x: number, y: number, r: number): void {
    const attr = ring.geometry.getAttribute("position") as BufferAttribute;
    const a = attr.array as Float32Array;
    // WebGPURenderer has no LineLoop: a Line whose last vertex repeats the first.
    for (let k = 0; k <= RING_SEGMENTS; k++) {
      const ang = (k / RING_SEGMENTS) * Math.PI * 2;
      const px = x + Math.cos(ang) * r;
      const py = y + Math.sin(ang) * r;
      a[k * 3] = px * CELL;
      a[k * 3 + 1] = surfaceY(m, px, py) + 0.25;
      a[k * 3 + 2] = py * CELL;
    }
    attr.needsUpdate = true;
    ring.geometry.computeBoundingSphere();
  }

  /** Rebuild object markers (few dozen objects → simply rebuild all). */
  objectsChanged(): void {
    for (const g of this.objGeoms) g.dispose();
    for (const mt of this.objMats) mt.dispose();
    this.objGeoms = [];
    this.objMats = [];
    this.objects.clear();
    const m = this.map;
    if (!m) return;
    const mat = (color: number, opacity = 1): Material => {
      const mt =
        opacity < 1
          ? new MeshBasicNodeMaterial({ color, transparent: true, opacity, depthWrite: false })
          : new MeshLambertNodeMaterial({ color, flatShading: true });
      this.objMats.push(mt);
      return mt;
    };
    const geo = <T extends BG>(g: T): T => {
      this.objGeoms.push(g);
      return g;
    };
    for (const o of m.objects) {
      const x = (o.pos.x + 0.5) * CELL;
      const z = (o.pos.y + 0.5) * CELL;
      const y = surfaceY(m, o.pos.x + 0.5, o.pos.y + 0.5);
      let mesh: Mesh;
      switch (o.kind) {
        case "startHub":
          mesh = new Mesh(geo(new CylinderGeometry(4, 5, 3, 6)), mat(slotColor(o.slot)));
          mesh.position.set(x, y + 1.5, z);
          break;
        case "expansionPad":
          mesh = new Mesh(geo(new CylinderGeometry(4, 4.4, 0.8, 6)), mat(0xe8eef5));
          mesh.position.set(x, y + 0.4, z);
          break;
        case "resourceNode":
          mesh = new Mesh(geo(new OctahedronGeometry(1.8)), mat(0xffd23a));
          mesh.position.set(x, y + 2, z);
          break;
        case "controlPoint": {
          mesh = new Mesh(geo(new TorusGeometry(Math.max(1, o.radius) * CELL, 0.35, 6, 48)), mat(0xff6ad5));
          mesh.rotation.x = Math.PI / 2;
          mesh.position.set(x, y + 0.5, z);
          break;
        }
        case "disasterZone": {
          mesh = new Mesh(geo(new CylinderGeometry(o.radius * CELL, o.radius * CELL, 0.3, 48)), mat(0xff4a1c, 0.18));
          mesh.position.set(x, y + 0.6, z);
          break;
        }
        case "prop": {
          const rot = ((o.rotation ?? 0) * Math.PI) / 2;
          switch (o.prop) {
            case "tree":
              mesh = new Mesh(geo(new ConeGeometry(1.2, 4, 6)), mat(0x2f8a3e));
              mesh.position.set(x, y + 2, z);
              break;
            case "crystal_rock":
              mesh = new Mesh(geo(new OctahedronGeometry(1.4)), mat(0xc17bff));
              mesh.scale.set(0.8, 1.6, 0.8);
              mesh.position.set(x, y + 1.6, z);
              break;
            case "bridge":
              mesh = new Mesh(geo(new BoxGeometry(CELL * 3, 0.4, CELL)), mat(0xb08355));
              mesh.position.set(x, y + 0.4, z);
              break;
            case "wall":
              mesh = new Mesh(geo(new BoxGeometry(CELL * 2, 2, 0.6)), mat(0x9a9aa6));
              mesh.position.set(x, y + 1, z);
              break;
            case "ruin":
              mesh = new Mesh(geo(new BoxGeometry(2.4, 1.6, 2.4)), mat(0x8c8270));
              mesh.position.set(x, y + 0.8, z);
              break;
            default:
              mesh = new Mesh(geo(new DodecahedronGeometry(1.3)), mat(0xa48a72));
              mesh.position.set(x, y + 1, z);
          }
          mesh.rotation.y = rot;
          break;
        }
      }
      mesh.userData.id = o.id;
      this.objects.add(mesh);
    }
    this.invalidate();
  }

  setOverlay(o: Float32Array | null): void {
    this.terrain.setOverlay(o);
    this.invalidate();
  }

  setGrid(v: boolean): void {
    this.terrain.setGridVisible(v);
    this.invalidate();
  }

  /** Renders the current view and returns it as PNG. */
  async screenshot(): Promise<Blob | null> {
    this.updateCamera();
    await this.renderer.renderAsync(this.scene, this.camera);
    return new Promise((res) => this.canvas.toBlob((b) => res(b), "image/png"));
  }

  private resize(): void {
    const parent = this.canvas.parentElement;
    const w = parent?.clientWidth ?? window.innerWidth;
    const h = parent?.clientHeight ?? window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  private updateCamera(): void {
    const c = this.cam;
    const m = this.map;
    if (m) {
      c.tx = Math.max(-20, Math.min(m.width * CELL + 20, c.tx));
      c.tz = Math.max(-20, Math.min(m.height * CELL + 20, c.tz));
    }
    c.pitch = Math.max(0.2, Math.min(1.5, c.pitch));
    c.dist = Math.max(12, Math.min(2400, c.dist));
    const ty = m ? surfaceY(m, c.tx / CELL, c.tz / CELL) : 0;
    const cp = Math.cos(c.pitch);
    this.camera.position.set(
      c.tx + Math.sin(c.yaw) * cp * c.dist,
      ty + Math.sin(c.pitch) * c.dist,
      c.tz + Math.cos(c.yaw) * cp * c.dist,
    );
    this.camera.lookAt(c.tx, ty, c.tz);
    this.camera.far = c.dist * 6 + 1000;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.invalidate();
    this.handlers?.onCameraChange();
  }

  private pan(dxPx: number, dyPx: number): void {
    const k = (this.cam.dist / Math.max(200, this.canvas.clientHeight)) * 1.1;
    const s = Math.sin(this.cam.yaw);
    const c = Math.cos(this.cam.yaw);
    // screen-right = (cos, -sin), screen-up (into view) = (-sin, -cos)
    this.cam.tx += (-dxPx * c - dyPx * s) * k;
    this.cam.tz += (dxPx * s - dyPx * c) * k;
    this.updateCamera();
  }

  private bindInput(): void {
    const el = this.canvas;
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("pointerdown", (e) => {
      el.setPointerCapture(e.pointerId);
      el.focus({ preventScroll: true });
      const orbit = e.button === 2 || (e.button === 0 && e.altKey && e.shiftKey);
      const pan = e.button === 1 || (e.button === 0 && this.spaceHeld);
      if (orbit || pan) {
        this.drag = { mode: orbit ? "orbit" : "pan", x: e.clientX, y: e.clientY, id: e.pointerId };
        e.preventDefault();
        return;
      }
      if (e.button === 0) {
        this.primaryDown = true;
        this.handlers?.onPointerDown(this.pick(e.clientX, e.clientY), e);
      }
    });
    el.addEventListener("pointermove", (e) => {
      if (this.drag && this.drag.id === e.pointerId) {
        const dx = e.clientX - this.drag.x;
        const dy = e.clientY - this.drag.y;
        this.drag.x = e.clientX;
        this.drag.y = e.clientY;
        if (this.drag.mode === "orbit") {
          this.cam.yaw -= dx * 0.006;
          this.cam.pitch += dy * 0.005;
          this.updateCamera();
        } else this.pan(dx, dy);
        return;
      }
      // Coalesced events give smooth strokes on high-rate mice.
      const evs = this.primaryDown && e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      const last = evs.length > 0 ? evs[evs.length - 1] : e;
      this.handlers?.onPointerMove(this.pick(last.clientX, last.clientY), e);
    });
    const up = (e: PointerEvent): void => {
      if (this.drag && this.drag.id === e.pointerId) {
        this.drag = null;
        return;
      }
      if (this.primaryDown && e.button === 0) {
        this.primaryDown = false;
        this.handlers?.onPointerUp(this.pick(e.clientX, e.clientY), e);
      }
    };
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("pointerleave", () => {
      if (!this.primaryDown) this.setRings(null, 0);
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const f = Math.exp(Math.sign(e.deltaY) * Math.min(1, Math.abs(e.deltaY) / 100) * 0.18);
        // zoom toward the cursor point
        const hit = this.pick(e.clientX, e.clientY);
        const old = this.cam.dist;
        this.cam.dist *= f;
        if (hit && f < 1) {
          const k = 1 - this.cam.dist / old;
          this.cam.tx += (hit.cx * CELL - this.cam.tx) * k;
          this.cam.tz += (hit.cy * CELL - this.cam.tz) * k;
        }
        this.updateCamera();
      },
      { passive: false },
    );
    window.addEventListener("keydown", (e) => {
      if (isTyping(e)) return;
      if (e.code === "Space") {
        this.spaceHeld = true;
        e.preventDefault();
      }
      if (!e.ctrlKey && !e.metaKey) this.keys.add(e.code);
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "Space") this.spaceHeld = false;
      this.keys.delete(e.code);
    });
    window.addEventListener("blur", () => {
      this.keys.clear();
      this.spaceHeld = false;
    });
  }

  private frame(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    // keyboard pan: arrows + W/A/D (S is the Smooth tool)
    let kx = 0;
    let ky = 0;
    if (this.keys.has("ArrowLeft") || this.keys.has("KeyA")) kx -= 1;
    if (this.keys.has("ArrowRight") || this.keys.has("KeyD")) kx += 1;
    if (this.keys.has("ArrowUp") || this.keys.has("KeyW")) ky -= 1;
    if (this.keys.has("ArrowDown")) ky += 1;
    if (kx || ky) {
      const fast = this.keys.has("ShiftLeft") || this.keys.has("ShiftRight") ? 2.5 : 1;
      const px = this.canvas.clientHeight * 0.9 * dt * fast;
      this.pan(-kx * px, -ky * px);
    }
    if (this.terrain.pending > 0) {
      this.terrain.update(6);
      this.needsRender = true;
    }
    if (!this.needsRender) return;
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
    this.frames++;
    if (now - this.fpsT > 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsT));
      this.frames = 0;
      this.fpsT = now;
    }
  }
}
