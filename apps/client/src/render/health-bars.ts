/**
 * World-space floating health bars for damaged or selected entities.
 *
 * Pure helpers (`hpColorHex`, `shouldShowHealthBar`, `clampHpRatio`) are three/DOM-free for unit
 * testing. `HealthBars` renders one instanced background bar + one instanced fill bar, both
 * billboarded toward the active camera quaternion with zero per-frame allocations.
 */
import { FACTIONS, UI } from "@faultline/art-tokens";
import { UNITS } from "@faultline/content";
import { EntityType, MAX_ENTITIES, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapEntityFlag, SnapField } from "@faultline/sim";
import {
  Color,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  type Object3D,
  PlaneGeometry,
  type Quaternion,
  Vector3,
} from "three/webgpu";
import type { EntityInterpolator } from "./interpolation.ts";
import type { GroundSampler } from "./units-renderer.ts";

/** Clamps `hp / maxHp` to `[0, 1]` (returns `0` when `maxHp <= 0`). */
export function clampHpRatio(hp: number, maxHp: number): number {
  if (maxHp <= 0) return 0;
  const ratio = hp / maxHp;
  if (ratio <= 0) return 0;
  if (ratio >= 1) return 1;
  return ratio;
}

/** True when an entity should display a floating health bar (damaged, corroded, or selected). */
export function shouldShowHealthBar(hp: number, maxHp: number, selected: boolean, flags = 0): boolean {
  return maxHp > 0 && (hp < maxHp || selected || (flags & SnapEntityFlag.Corroded) !== 0);
}

/** Health bar fill colour from `@faultline/art-tokens` UI ramp (acid-lime tint while Corroded). */
export function hpColorHex(hpRatio: number, flags = 0): string {
  if ((flags & SnapEntityFlag.Corroded) !== 0) return FACTIONS.verdant.energy;
  if (hpRatio > 0.6) return UI.healthHigh;
  if (hpRatio > 0.3) return UI.healthMid;
  return UI.healthLow;
}

const BAR_HUB = [6.4, 0.58, 4.8] as const;
const BAR_BUILDING = [3.6, 0.42, 3.6] as const;
const BAR_DOZER = [2.6, 0.34, 2.1] as const;
const BAR_UNIT = [1.6, 0.26, 2.05] as const;
const BAR_TANK = [2.4, 0.32, 2.35] as const;
const BAR_AIR = [2.8, 0.32, 5.0] as const;
const BAR_TITAN = [4.6, 0.52, 6.0] as const;

const UNIT_BAR_BY_DEF: readonly (readonly [number, number, number])[] = UNITS.map((u) => {
  switch (u.role) {
    case "super":
      return BAR_TITAN;
    case "aircraft":
      return BAR_AIR;
    case "terraformer":
      return BAR_DOZER;
    case "mainTank":
    case "antiAir":
    case "artillery":
    case "scout":
      return BAR_TANK;
    default:
      return BAR_UNIT;
  }
});

function barMetrics(type: number, def: number): readonly [number, number, number] {
  switch (type) {
    case EntityType.Hub:
      return BAR_HUB;
    case EntityType.Building:
      return BAR_BUILDING;
    case EntityType.Dozer:
      return BAR_DOZER;
    case EntityType.Unit:
      return (def >= 0 && def < UNIT_BAR_BY_DEF.length ? UNIT_BAR_BY_DEF[def] : undefined) ?? BAR_UNIT;
    default:
      return BAR_UNIT;
  }
}

export interface EntityIdSet {
  has(id: number): boolean;
}

export class HealthBars {
  readonly bgMesh: InstancedMesh;
  readonly fillMesh: InstancedMesh;
  private readonly capacity: number;
  private readonly geometry: PlaneGeometry;
  private readonly bgMat: MeshBasicNodeMaterial;
  private readonly fillMat: MeshBasicNodeMaterial;
  private readonly fillColorAttr: InstancedBufferAttribute;
  private readonly hpHigh = new Color(UI.healthHigh);
  private readonly hpMid = new Color(UI.healthMid);
  private readonly hpLow = new Color(UI.healthLow);
  private readonly hpCorroded = new Color(FACTIONS.verdant.energy);
  private readonly pos = new Vector3();
  private readonly scale = new Vector3();
  private readonly right = new Vector3();
  private readonly forward = new Vector3();
  private readonly mat = new Matrix4();

  constructor(parent: Object3D, capacity = MAX_ENTITIES) {
    this.capacity = capacity;
    this.geometry = new PlaneGeometry(1, 1);
    this.bgMat = new MeshBasicNodeMaterial({
      color: UI.bg,
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
    });
    this.fillMat = new MeshBasicNodeMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
    });
    this.bgMesh = new InstancedMesh(this.geometry, this.bgMat, capacity);
    this.bgMesh.name = "health-bars:bg";
    this.bgMesh.count = 0;
    this.bgMesh.visible = false;
    this.bgMesh.frustumCulled = false;
    this.bgMesh.renderOrder = 10;

    this.fillColorAttr = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.fillMesh = new InstancedMesh(this.geometry, this.fillMat, capacity);
    this.fillMesh.instanceColor = this.fillColorAttr;
    this.fillMesh.name = "health-bars:fill";
    this.fillMesh.count = 0;
    this.fillMesh.visible = false;
    this.fillMesh.frustumCulled = false;
    this.fillMesh.renderOrder = 11;

    parent.add(this.bgMesh);
    parent.add(this.fillMesh);
  }

  get visibleCount(): number {
    return this.bgMesh.count;
  }

  update(
    snapshot: Int32Array,
    interp: EntityInterpolator,
    ground: GroundSampler,
    selectedIds: EntityIdSet,
    cameraQuat: Quaternion,
    /** Top of what is drawn for each record above its ground (m): bars stay above it. */
    tops?: Float32Array,
  ): void {
    const n = snapshot[1] as number;
    const bgArr = this.bgMesh.instanceMatrix.array as Float32Array;
    const fillArr = this.fillMesh.instanceMatrix.array as Float32Array;
    const fillCol = this.fillColorAttr.array as Float32Array;

    this.right.set(1, 0, 0).applyQuaternion(cameraQuat);
    this.forward.set(0, 0, 1).applyQuaternion(cameraQuat);
    const rx = this.right.x;
    const ry = this.right.y;
    const rz = this.right.z;
    const fx = this.forward.x * 0.03;
    const fy = this.forward.y * 0.03;
    const fz = this.forward.z * 0.03;

    let count = 0;
    for (let i = 0; i < n; i++) {
      if (count >= this.capacity) break;
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const id = snapshot[o + SnapField.Id] as number;
      const hp = snapshot[o + SnapField.Hp] as number;
      const maxHp = snapshot[o + SnapField.MaxHp] as number;
      const flags = snapshot[o + SnapField.Flags] as number;
      if (!shouldShowHealthBar(hp, maxHp, selectedIds.has(id), flags)) continue;

      const type = snapshot[o + SnapField.Type] as number;
      const def = snapshot[o + SnapField.Def] as number;
      const metrics = barMetrics(type, def);
      const w = metrics[0];
      const h = metrics[1];
      const shape = (flags & SnapEntityFlag.Building) !== 0 ? metrics[2] * 0.65 : metrics[2];
      const lift = Math.max(shape, (tops?.[i] ?? 0) + h);

      const x = interp.x[i] as number;
      const z = interp.z[i] as number;
      const y = ground(x, z) + lift;

      // Background bar centered above the entity, facing the camera.
      this.pos.set(x, y, z);
      this.scale.set(w, h, 1);
      this.mat.compose(this.pos, cameraQuat, this.scale);
      this.mat.toArray(bgArr, count * 16);

      // Fill bar inset slightly and left-aligned along the camera's right vector.
      const ratio = clampHpRatio(hp, maxHp);
      const innerW = w * 0.92;
      const innerH = h * 0.66;
      const fillW = innerW * ratio;
      const offsetX = (fillW - innerW) * 0.5;
      this.pos.set(x + rx * offsetX + fx, y + ry * offsetX + fy, z + rz * offsetX + fz);
      this.scale.set(fillW, innerH, 1);
      this.mat.compose(this.pos, cameraQuat, this.scale);
      this.mat.toArray(fillArr, count * 16);

      const c =
        (flags & SnapEntityFlag.Corroded) !== 0
          ? this.hpCorroded
          : ratio > 0.6
            ? this.hpHigh
            : ratio > 0.3
              ? this.hpMid
              : this.hpLow;
      const ci = count * 3;
      fillCol[ci] = c.r;
      fillCol[ci + 1] = c.g;
      fillCol[ci + 2] = c.b;
      count++;
    }

    this.bgMesh.count = count;
    this.fillMesh.count = count;
    const vis = count > 0;
    this.bgMesh.visible = vis;
    this.fillMesh.visible = vis;
    if (vis) {
      markPrefix(this.bgMesh.instanceMatrix, count * 16);
      markPrefix(this.fillMesh.instanceMatrix, count * 16);
      markPrefix(this.fillColorAttr, count * 3);
    }
  }

  dispose(): void {
    this.bgMesh.removeFromParent();
    this.fillMesh.removeFromParent();
    this.bgMesh.dispose();
    this.fillMesh.dispose();
    this.geometry.dispose();
    this.bgMat.dispose();
    this.fillMat.dispose();
  }
}

function markPrefix(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}
