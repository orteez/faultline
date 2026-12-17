/**
 * Selection feedback visuals owned by the input layer: flat rings under selected entities
 * (one InstancedMesh), order markers that shrink and fade, and the DOM drag box.
 * Deliberately separate from the renderer's unit meshes (render/ is owned by the render workstream).
 */
import { EntityType } from "@faultline/sim";
import {
  Color,
  DoubleSide,
  InstancedMesh,
  Mesh,
  MeshBasicNodeMaterial,
  Object3D,
  RingGeometry,
  type Scene,
} from "three/webgpu";
import { SmartOrder } from "./orders.ts";

const MAX_RINGS = 1024;
const MARKER_LIFE_S = 0.6;
const RING_COLOR_OWN = 0x7dff9a;
const MARKER_COLORS: Record<number, number> = {
  [SmartOrder.Move]: 0x7dff9a,
  [SmartOrder.AttackMove]: 0xffb020,
  [SmartOrder.Attack]: 0xff3b30,
};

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

export class SelectionOverlay {
  private readonly rings: InstancedMesh;
  private readonly dummy = new Object3D();
  private readonly tmp = new Float64Array(4);
  private readonly markers: { mesh: Mesh; mat: MeshBasicNodeMaterial; age: number }[] = [];
  private readonly markerGeo = new RingGeometry(0.9, 1.3, 32);
  private readonly scene: Scene;
  readonly box: HTMLDivElement;

  constructor(scene: Scene, container: HTMLElement = document.body) {
    this.scene = scene;
    const geo = new RingGeometry(0.85, 1, 32);
    geo.rotateX(-Math.PI / 2);
    this.markerGeo.rotateX(-Math.PI / 2);
    const mat = new MeshBasicNodeMaterial({
      color: RING_COLOR_OWN,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      side: DoubleSide,
    });
    this.rings = new InstancedMesh(geo, mat, MAX_RINGS);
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

  /** Places one ring per selected entity. `place(i)` returns [x, groundY, z, type] or null. */
  setRings(count: number, place: (i: number, out: Float64Array) => boolean): void {
    const tmp = this.tmp;
    let n = 0;
    for (let i = 0; i < count && n < MAX_RINGS; i++) {
      if (!place(i, tmp)) continue;
      const r = ringRadius(tmp[3]);
      this.dummy.position.set(tmp[0], tmp[1] + 0.15, tmp[2]);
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
    const mat = new MeshBasicNodeMaterial({
      color: new Color(MARKER_COLORS[order] ?? 0xffffff),
      transparent: true,
      opacity: 1,
      depthWrite: false,
      side: DoubleSide,
    });
    const mesh = new Mesh(this.markerGeo, mat);
    mesh.position.set(x, y + 0.2, z);
    mesh.renderOrder = 11;
    this.scene.add(mesh);
    this.markers.push({ mesh, mat, age: 0 });
  }

  update(dt: number): void {
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const m = this.markers[i];
      m.age += dt;
      const k = Math.min(1, m.age / MARKER_LIFE_S);
      const s = 2.2 - 1.4 * k;
      m.mesh.scale.set(s, 1, s);
      m.mat.opacity = 1 - k;
      if (k >= 1) {
        this.scene.remove(m.mesh);
        m.mat.dispose();
        this.markers.splice(i, 1);
      }
    }
  }
}
