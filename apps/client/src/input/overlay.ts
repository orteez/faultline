/**
 * Selection feedback visuals owned by the input layer: flat rings under selected entities
 * (one InstancedMesh), pooled order-specific 3D ground markers (Move converging chevrons,
 * Attack-Move 4-tick crosshair reticle, Attack target-lock corner brackets), and the DOM drag box.
 * Deliberately separate from the renderer's unit meshes (render/ is owned by the render workstream).
 */
import { EntityType } from "@faultline/sim";
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicNodeMaterial,
  Object3D,
  RingGeometry,
  type Scene,
} from "three/webgpu";
import { SmartOrder } from "./orders.ts";

const MAX_RINGS = 1024;
const MAX_ACTIVE_MARKERS = 24;
export const MARKER_LIFE_S = 0.6;
const RING_COLOR_OWN = 0x7dff9a;

export const MARKER_COLORS: Readonly<Record<number, number>> = {
  [SmartOrder.Move]: 0x7dff9a,
  [SmartOrder.AttackMove]: 0xffb020,
  [SmartOrder.Attack]: 0xff3b30,
};

export interface MarkerFrameState {
  readonly ringScale: number;
  readonly ringOpacity: number;
  readonly glyphScale: number;
  readonly glyphOpacity: number;
  readonly glyphRotationY: number;
}

export function ringRadius(type: number): number {
  switch (type) {
    case EntityType.Hub:
      return 5;
    case EntityType.Building:
      return 3;
    case EntityType.Dozer:
      return 1.9;
    default:
      return 1.1;
  }
}

/**
 * Pure animation curve for each `SmartOrder` ground marker at normalized age `progress` in `[0, 1]`.
 * Respects `reducedMotion` by holding a steady readable scale and fading opacity smoothly.
 */
export function markerFrameState(order: SmartOrder, progress: number, reducedMotion = false): MarkerFrameState {
  const k = Math.min(1, Math.max(0, progress));
  const fade = 1 - k;

  if (reducedMotion) {
    const baseRing = order === SmartOrder.Attack ? 1.08 : 1.2;
    const baseGlyph = order === SmartOrder.Attack ? 1.02 : 1.08;
    return {
      ringScale: baseRing,
      ringOpacity: fade * 0.9,
      glyphScale: baseGlyph,
      glyphOpacity: fade,
      glyphRotationY: 0,
    };
  }

  const easeOut = 1 - fade * fade;
  switch (order) {
    case SmartOrder.Attack: {
      const snap = 1 - fade * fade * fade;
      const sharpPulse = 1 + 0.14 * Math.sin(k * Math.PI * 5) * fade;
      return {
        ringScale: (1.46 - 0.54 * snap) * sharpPulse,
        ringOpacity: Math.min(1, fade * 1.2),
        glyphScale: 2.05 - 1.12 * snap,
        glyphOpacity: Math.min(1, fade * 1.35),
        glyphRotationY: (1 - snap) * (Math.PI / 6),
      };
    }
    case SmartOrder.AttackMove: {
      const pulse = 1 + 0.12 * Math.sin(k * Math.PI * 3);
      return {
        ringScale: (1.3 - 0.22 * easeOut) * pulse,
        ringOpacity: fade * (0.86 + 0.14 * Math.sin(k * Math.PI * 4)),
        glyphScale: 1.56 - 0.56 * easeOut,
        glyphOpacity: Math.min(1, fade * 1.3),
        glyphRotationY: 0,
      };
    }
    default: {
      // SmartOrder.Move: expanding outer ring + inward-converging chevrons.
      return {
        ringScale: 0.55 + 1.12 * easeOut,
        ringOpacity: fade * 0.9,
        glyphScale: 1.76 - 1.04 * easeOut,
        glyphOpacity: Math.min(1, fade * 1.25),
        glyphRotationY: 0,
      };
    }
  }
}

/** Builds 4 inward-pointing chevrons on the XZ plane (`y = 0`) converging on the origin. */
function createMoveChevronGeometry(): BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const rTip = 0.24;
  const rBack = 0.72;
  const stroke = 0.18;
  const halfW = 0.34;

  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const base = i * 6;
    const pts: readonly (readonly [number, number])[] = [
      [rBack, -halfW],
      [rBack + stroke, -halfW],
      [rTip, 0],
      [rTip + stroke * 1.2, 0],
      [rBack, halfW],
      [rBack + stroke, halfW],
    ];
    for (const [rx, rz] of pts) {
      positions.push(rx * c - rz * s, 0, rx * s + rz * c);
    }
    indices.push(base, base + 1, base + 3, base, base + 3, base + 2);
    indices.push(base + 2, base + 3, base + 5, base + 2, base + 5, base + 4);
  }

  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geo.setIndex(indices);
  return geo;
}

/** Builds a 4-tick cardinal crosshair reticle with a center diamond on the XZ plane (`y = 0`). */
function createAttackMoveCrosshairGeometry(): BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const pushQuad = (
    ax: number,
    az: number,
    bx: number,
    bz: number,
    cx: number,
    cz: number,
    dx: number,
    dz: number,
  ): void => {
    const base = vertCount;
    positions.push(ax, 0, az, bx, 0, bz, cx, 0, cz, dx, 0, dz);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    vertCount += 4;
  };

  const rIn = 0.3;
  const rOut = 1.24;
  const hw = 0.085;
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const rot = (lx: number, lz: number): [number, number] => [lx * c - lz * s, lx * s + lz * c];
    const [ax, az] = rot(rIn, -hw);
    const [bx, bz] = rot(rOut, -hw);
    const [cx, cz] = rot(rOut, hw);
    const [dx, dz] = rot(rIn, hw);
    pushQuad(ax, az, bx, bz, cx, cz, dx, dz);
  }

  // Center diamond pip.
  const d = 0.14;
  pushQuad(0, -d, d, 0, 0, d, -d, 0);

  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geo.setIndex(indices);
  return geo;
}

/** Builds 4 L-shaped target-lock corner brackets (`NE, NW, SE, SW`) on the XZ plane (`y = 0`). */
function createAttackBracketsGeometry(): BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const pushRect = (x0: number, z0: number, x1: number, z1: number): void => {
    const minX = Math.min(x0, x1);
    const maxX = Math.max(x0, x1);
    const minZ = Math.min(z0, z1);
    const maxZ = Math.max(z0, z1);
    const base = vertCount;
    positions.push(minX, 0, minZ, maxX, 0, minZ, maxX, 0, maxZ, minX, 0, maxZ);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    vertCount += 4;
  };

  const corner = 0.92;
  const arm = 0.46;
  const thick = 0.13;
  const signs: readonly (readonly [number, number])[] = [
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  for (const [sx, sz] of signs) {
    const cx = sx * corner;
    const cz = sz * corner;
    // Horizontal arm along X.
    pushRect(cx, cz, cx - sx * arm, cz - sz * thick);
    // Vertical arm along Z (trimmed by `thick` so the corner doesn't double-overdraw).
    pushRect(cx, cz - sz * thick, cx - sx * thick, cz - sz * arm);
  }

  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geo.setIndex(indices);
  return geo;
}

interface PooledMarker {
  readonly group: Group;
  readonly ringMesh: Mesh;
  readonly ringMat: MeshBasicNodeMaterial;
  readonly glyphMesh: Mesh;
  readonly glyphMat: MeshBasicNodeMaterial;
  order: SmartOrder;
  age: number;
  x: number;
  z: number;
  baseY: number;
}

export class SelectionOverlay {
  private readonly rings: InstancedMesh;
  private readonly ringsGeo: RingGeometry;
  private readonly ringsMat: MeshBasicNodeMaterial;
  private readonly dummy = new Object3D();
  private readonly tmp = new Float64Array(4);
  private readonly markers: PooledMarker[] = [];
  private readonly pool: PooledMarker[] = [];
  private readonly outerRingGeo = new RingGeometry(0.84, 1.05, 32);
  private readonly sharpRingGeo = new RingGeometry(0.88, 1.02, 24);
  private readonly moveGlyphGeo = createMoveChevronGeometry();
  private readonly attackMoveGlyphGeo = createAttackMoveCrosshairGeometry();
  private readonly attackGlyphGeo = createAttackBracketsGeometry();
  private readonly scene: Scene;
  private groundAt: ((x: number, z: number) => number) | undefined;
  private reducedMotion = false;
  readonly box: HTMLDivElement;

  constructor(scene: Scene, container: HTMLElement = document.body, groundAt?: (x: number, z: number) => number) {
    this.scene = scene;
    this.groundAt = groundAt;
    this.ringsGeo = new RingGeometry(0.85, 1, 32);
    this.ringsGeo.rotateX(-Math.PI / 2);
    this.outerRingGeo.rotateX(-Math.PI / 2);
    this.sharpRingGeo.rotateX(-Math.PI / 2);
    this.ringsMat = new MeshBasicNodeMaterial({
      color: RING_COLOR_OWN,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      side: DoubleSide,
    });
    this.rings = new InstancedMesh(this.ringsGeo, this.ringsMat, MAX_RINGS);
    this.rings.count = 0;
    this.rings.frustumCulled = false;
    this.rings.renderOrder = 10;
    scene.add(this.rings);

    this.box = document.createElement("div");
    this.box.id = "select-box";
    Object.assign(this.box.style, {
      position: "fixed",
      border: "1px solid rgb(125 255 154 / 90%)",
      background: "rgb(125 255 154 / 12%)",
      pointerEvents: "none",
      display: "none",
      zIndex: "5",
    } satisfies Partial<CSSStyleDeclaration>);
    container.appendChild(this.box);
  }

  setGroundSampler(groundAt: (x: number, z: number) => number): void {
    this.groundAt = groundAt;
  }

  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
  }

  get activeMarkerCount(): number {
    return this.markers.length;
  }

  get pooledMarkerCount(): number {
    return this.pool.length;
  }

  /** Places one ring per selected entity. `place(i)` returns [x, groundY, z, type] or false. */
  setRings(count: number, place: (i: number, out: Float64Array) => boolean): void {
    const tmp = this.tmp;
    let n = 0;
    for (let i = 0; i < count && n < MAX_RINGS; i++) {
      if (!place(i, tmp)) continue;
      const r = ringRadius(tmp[3] ?? 0);
      this.dummy.position.set(tmp[0] ?? 0, (tmp[1] ?? 0) + 0.15, tmp[2] ?? 0);
      this.dummy.scale.set(r, 1, r);
      this.dummy.updateMatrix();
      this.rings.setMatrixAt(n++, this.dummy.matrix);
    }
    this.rings.count = n;
    this.rings.instanceMatrix.needsUpdate = true;
  }

  showBox(x0: number, y0: number, x1: number, y1: number): void {
    const s = this.box.style;
    s.display = "block";
    s.left = `${Math.min(x0, x1)}px`;
    s.top = `${Math.min(y0, y1)}px`;
    s.width = `${Math.abs(x1 - x0)}px`;
    s.height = `${Math.abs(y1 - y0)}px`;
  }

  hideBox(): void {
    this.box.style.display = "none";
  }

  /** Immediate local acknowledgement of an order (EXPERIENCE §3: "marker"). */
  marker(x: number, y: number, z: number, order: SmartOrder): void {
    if (order === SmartOrder.None) return;
    let entry: PooledMarker | undefined;
    if (this.markers.length >= MAX_ACTIVE_MARKERS) {
      entry = this.markers.shift();
      if (entry) this.scene.remove(entry.group);
    } else {
      entry = this.pool.pop();
    }
    if (!entry) entry = this.createPooledMarker();

    const hex = MARKER_COLORS[order] ?? 0xffffff;
    entry.order = order;
    entry.age = 0;
    entry.x = x;
    entry.z = z;
    entry.baseY = y;
    entry.group.name =
      order === SmartOrder.Attack
        ? "order-marker:attack"
        : order === SmartOrder.AttackMove
          ? "order-marker:attack-move"
          : "order-marker:move";
    entry.ringMesh.geometry = order === SmartOrder.Attack ? this.sharpRingGeo : this.outerRingGeo;
    entry.glyphMesh.geometry = this.glyphGeometryFor(order);
    entry.ringMat.color.setHex(hex);
    entry.glyphMat.color.setHex(hex);

    const groundY = this.groundAt ? this.groundAt(x, z) : y;
    entry.group.position.set(x, groundY + 0.2, z);
    this.applyFrameState(entry, 0);
    this.scene.add(entry.group);
    this.markers.push(entry);
  }

  update(dt: number, reducedMotion = this.reducedMotion): void {
    this.reducedMotion = reducedMotion;
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const m = this.markers[i];
      if (!m) continue;
      m.age += dt;
      const k = Math.min(1, m.age / MARKER_LIFE_S);
      if (k >= 1) {
        this.scene.remove(m.group);
        this.markers.splice(i, 1);
        this.pool.push(m);
        continue;
      }
      const groundY = this.groundAt ? this.groundAt(m.x, m.z) : m.baseY;
      m.group.position.y = groundY + 0.2;
      this.applyFrameState(m, k);
    }
  }

  dispose(): void {
    this.scene.remove(this.rings);
    this.rings.dispose();
    this.ringsGeo.dispose();
    this.ringsMat.dispose();

    for (const m of this.markers) {
      this.scene.remove(m.group);
      m.ringMat.dispose();
      m.glyphMat.dispose();
    }
    this.markers.length = 0;

    for (const m of this.pool) {
      m.ringMat.dispose();
      m.glyphMat.dispose();
    }
    this.pool.length = 0;

    this.outerRingGeo.dispose();
    this.sharpRingGeo.dispose();
    this.moveGlyphGeo.dispose();
    this.attackMoveGlyphGeo.dispose();
    this.attackGlyphGeo.dispose();

    if (typeof this.box.remove === "function") {
      this.box.remove();
    }
  }

  private glyphGeometryFor(order: SmartOrder): BufferGeometry {
    switch (order) {
      case SmartOrder.Attack:
        return this.attackGlyphGeo;
      case SmartOrder.AttackMove:
        return this.attackMoveGlyphGeo;
      default:
        return this.moveGlyphGeo;
    }
  }

  private createPooledMarker(): PooledMarker {
    const ringMat = new MeshBasicNodeMaterial({
      color: new Color(0xffffff),
      transparent: true,
      opacity: 1,
      depthWrite: false,
      side: DoubleSide,
    });
    const glyphMat = new MeshBasicNodeMaterial({
      color: new Color(0xffffff),
      transparent: true,
      opacity: 1,
      depthWrite: false,
      side: DoubleSide,
    });
    const ringMesh = new Mesh(this.outerRingGeo, ringMat);
    ringMesh.name = "marker-ring";
    ringMesh.frustumCulled = false;
    ringMesh.renderOrder = 11;

    const glyphMesh = new Mesh(this.moveGlyphGeo, glyphMat);
    glyphMesh.name = "marker-glyph";
    glyphMesh.position.y = 0.02;
    glyphMesh.frustumCulled = false;
    glyphMesh.renderOrder = 12;

    const group = new Group();
    group.add(ringMesh, glyphMesh);
    return {
      group,
      ringMesh,
      ringMat,
      glyphMesh,
      glyphMat,
      order: SmartOrder.Move,
      age: 0,
      x: 0,
      z: 0,
      baseY: 0,
    };
  }

  private applyFrameState(entry: PooledMarker, progress: number): void {
    const state = markerFrameState(entry.order, progress, this.reducedMotion);
    entry.ringMesh.scale.set(state.ringScale, 1, state.ringScale);
    entry.ringMat.opacity = state.ringOpacity;
    entry.glyphMesh.scale.set(state.glyphScale, 1, state.glyphScale);
    entry.glyphMesh.rotation.y = state.glyphRotationY;
    entry.glyphMat.opacity = state.glyphOpacity;
  }
}
