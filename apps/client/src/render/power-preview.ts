/**
 * Interactive 3D leader-power aiming controller, pure targeting geometry helpers,
 * and terrain-conforming Three.js ground preview (rings, discs, directional corridors,
 * chevrons, Vex dual tunnel mouths, and floating HUD/cursor prompt).
 *
 * All targeting math and state transitions (`resolveLeaderPower`, `extractPowerGeometry`,
 * `computeLineAim`, `evaluatePowerTarget`, `PowerAimController`) are Three/DOM-free for
 * direct unit testing. `PowerPreviewRenderer` updates pre-allocated geometries in place
 * with zero per-frame heap allocations.
 */
import { LEADERS as ART_LEADERS, type LeaderId, UI, VFX } from "@faultline/art-tokens";
import { LEADERS, POWERS, type Power, type Targeting } from "@faultline/content";
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  Mesh,
  MeshBasicNodeMaterial,
  type Object3D,
} from "three/webgpu";
import { CELL_SIZE } from "../terrain-mesh.ts";
import type { GroundSampler } from "./units-renderer.ts";

/** Fallback radius (metres) for a point/spawn/status power without an explicit shape radius. */
export const DEFAULT_POWER_RADIUS_M = 6;
/** Visual mouth ring radius (metres) for Vex's dual tunnel endpoints. */
export const TUNNEL_MOUTH_RADIUS_M = 2.4;

const FALLBACK_SIGNATURE_HEX = "#ffb020";
const FALLBACK_CORE_HEX = "#ffe7a3";

const RING_SEGMENTS = 64;
const DISC_RINGS = 4;
const DISC_SEGMENTS = 48;
const CORRIDOR_LEN_STEPS = 28;
const CORRIDOR_WID_STEPS = 6;
const CHEVRON_COUNT = 3;

const RING_LIFT = 0.2;
const FILL_LIFT = 0.14;
const CHEVRON_LIFT = 0.24;

const LEADER_BY_ID: ReadonlyMap<string, (typeof LEADERS)[number]> = new Map(LEADERS.map((l) => [l.id, l]));
const POWER_BY_ID: ReadonlyMap<string, Power> = new Map(POWERS.map((p) => [p.id, p]));

/** Precomputed unit circle table for zero-trig-call vertex updates. */
function makeCircleLut(segments: number): { cos: Float32Array; sin: Float32Array } {
  const cos = new Float32Array(segments + 1);
  const sin = new Float32Array(segments + 1);
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    cos[i] = Math.cos(a);
    sin[i] = Math.sin(a);
  }
  return { cos, sin };
}

const RING_LUT = makeCircleLut(RING_SEGMENTS);
const DISC_LUT = makeCircleLut(DISC_SEGMENTS);

// ------------------------------------------------------------------ pure targeting helpers

export interface PowerShapeSpec {
  readonly kind: "circle" | "line" | "instant";
  readonly radiusM: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly isTunnel: boolean;
}

export interface LineAimInput {
  readonly cx: number;
  readonly cy: number;
  /** World pointer coordinates in metres; null when hovering before dragging. */
  readonly aimWorldX: number | null;
  readonly aimWorldZ: number | null;
  readonly width: number;
  readonly height: number;
  readonly lengthM: number;
  readonly widthM: number;
  /** True for `vex_tunnel`, where `(cx2, cy2)` places the second mouth up to `lengthM`. */
  readonly variableLength: boolean;
  /** Camera yaw in radians (`0` looks north `-Z`, so screen-right is east `+X`). */
  readonly cameraYaw?: number;
}

export interface LineAimResult {
  readonly cx: number;
  readonly cy: number;
  readonly cx2: number;
  readonly cy2: number;
  readonly startX: number;
  readonly startZ: number;
  readonly endX: number;
  readonly endZ: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly angleRad: number;
  readonly usedDefault: boolean;
  readonly isTunnel: boolean;
}

export interface TargetEvalOptions {
  readonly width: number;
  readonly height: number;
  readonly fogActive?: boolean;
  readonly seesPoint?: (wx: number, wz: number) => boolean;
  readonly inRange?: (wx: number, wz: number, rangeM: number) => boolean;
  readonly cameraYaw?: number;
}

export interface TargetEvaluation {
  readonly valid: boolean;
  readonly reason: string | null;
}

export type PreviewDescriptor =
  | {
      readonly kind: "point";
      readonly power: Power;
      readonly cx: number;
      readonly cy: number;
      readonly wx: number;
      readonly wz: number;
      readonly radiusM: number;
      readonly valid: boolean;
      readonly reason: string | null;
      readonly prompt: string;
    }
  | {
      readonly kind: "line";
      readonly power: Power;
      readonly dragging: boolean;
      readonly aim: LineAimResult;
      readonly startRadiusM: number;
      readonly valid: boolean;
      readonly reason: string | null;
      readonly prompt: string;
    };

export interface CastPowerIntent {
  readonly slot: number;
  readonly power: Power;
  readonly cx: number;
  readonly cy: number;
  readonly cx2: number;
  readonly cy2: number;
}

function clampCell(v: number, size: number): number {
  return Math.min(Math.max(0, Math.trunc(v)), Math.max(0, size - 1));
}

/** Resolves the `Power` definition for a leader's slot (`0..2` active, `3` ultimate). */
export function resolveLeaderPower(leaderId: string, slot: number): Power | null {
  if (slot < 0 || slot > 3) return null;
  const leader = LEADER_BY_ID.get(leaderId);
  if (!leader) return null;
  const id = slot === 3 ? leader.ultimate : leader.powers[slot];
  return id ? (POWER_BY_ID.get(id) ?? null) : null;
}

/** Resolves a `Power` definition directly by id. */
export function powerById(powerId: string): Power | null {
  return POWER_BY_ID.get(powerId) ?? null;
}

/** Signature & core hex colours for a leader from `@faultline/art-tokens`. */
export function leaderPreviewColors(leaderId: string): { signature: string; core: string } {
  if (Object.hasOwn(ART_LEADERS, leaderId)) {
    const c = ART_LEADERS[leaderId as LeaderId];
    return { signature: c.signature, core: c.core };
  }
  return { signature: FALLBACK_SIGNATURE_HEX, core: FALLBACK_CORE_HEX };
}

/** True for powers that cast immediately on HUD click / hotkey without ground targeting. */
export function isInstantPowerTargeting(targeting: Targeting): boolean {
  return targeting === "global" || targeting === "self" || targeting === "enemyBase";
}

/**
 * Cell sent with an immediate `CastPower` (`global`, `self`, or `enemyBase`).
 * For `enemyBase` (`vex_undermine`), passing the camera target lets `Sim.castPower`
 * pick the enemy Hub closest to where the player is looking in multi-base matches.
 */
export function resolveInstantCastCell(
  targeting: Targeting,
  width: number,
  height: number,
  focusWorldX?: number,
  focusWorldZ?: number,
): { cx: number; cy: number } {
  const midX = clampCell(Math.floor(width / 2), width);
  const midY = clampCell(Math.floor(height / 2), height);
  if (
    targeting === "enemyBase" &&
    focusWorldX !== undefined &&
    focusWorldZ !== undefined &&
    Number.isFinite(focusWorldX) &&
    Number.isFinite(focusWorldZ)
  ) {
    return {
      cx: clampCell(Math.floor(focusWorldX / CELL_SIZE), width),
      cy: clampCell(Math.floor(focusWorldZ / CELL_SIZE), height),
    };
  }
  return { cx: midX, cy: midY };
}

/** Extracts the primary ground preview geometry from a `Power`'s effects. */
export function extractPowerGeometry(power: Power): PowerShapeSpec {
  if (isInstantPowerTargeting(power.targeting)) {
    let radiusM = 0;
    for (const ef of power.effects) {
      if (ef.shape.kind === "circle" && ef.shape.radiusM > radiusM) radiusM = ef.shape.radiusM;
      else if (ef.shape.kind === "square" && ef.shape.halfSizeM > radiusM) radiusM = ef.shape.halfSizeM;
    }
    return { kind: "instant", radiusM, lengthM: 0, widthM: 0, isTunnel: false };
  }

  if (power.targeting === "line") {
    let lengthM = 0;
    let widthM = 0;
    let isTunnel = power.id === "vex_tunnel";
    for (const ef of power.effects) {
      if (ef.shape.kind === "line") {
        if (ef.shape.lengthM > lengthM) lengthM = ef.shape.lengthM;
        if (ef.shape.widthM > widthM) widthM = ef.shape.widthM;
      }
      if (ef.kind === "spawn" && ef.what === "tunnel" && ef.count === 2) isTunnel = true;
    }
    return {
      kind: "line",
      radiusM: isTunnel ? TUNNEL_MOUTH_RADIUS_M : Math.max(1.8, (widthM || 4) * 0.5),
      lengthM: lengthM > 0 ? lengthM : 20,
      widthM: widthM > 0 ? widthM : 4,
      isTunnel,
    };
  }

  let radiusM = 0;
  for (const ef of power.effects) {
    if (ef.shape.kind === "circle" && ef.shape.radiusM > radiusM) radiusM = ef.shape.radiusM;
    else if (ef.shape.kind === "square" && ef.shape.halfSizeM > radiusM) radiusM = ef.shape.halfSizeM;
  }
  return {
    kind: "circle",
    radiusM: radiusM > 0 ? radiusM : DEFAULT_POWER_RADIUS_M,
    lengthM: 0,
    widthM: 0,
    isTunnel: false,
  };
}

/**
 * Sensible default line direction perpendicular to the camera's view (screen-right).
 * At default `yaw = 0` (looking north `-Z`), this points east `(+1, 0)`.
 */
export function defaultLineDirection(cameraYaw = 0): { dx: number; dz: number } {
  const yaw = Number.isFinite(cameraYaw) ? cameraYaw : 0;
  return { dx: Math.cos(yaw), dz: -Math.sin(yaw) };
}

/** Maximum ray distance `t` from `(x0, z0)` along `(dx, dz)` inside `[minX, maxX] × [minZ, maxZ]`. */
function clipRayToBox(
  x0: number,
  z0: number,
  dx: number,
  dz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  maxT: number,
): number {
  let t = maxT;
  if (dx > 1e-6) t = Math.min(t, (maxX - x0) / dx);
  else if (dx < -1e-6) t = Math.min(t, (minX - x0) / dx);
  if (dz > 1e-6) t = Math.min(t, (maxZ - z0) / dz);
  else if (dz < -1e-6) t = Math.min(t, (minZ - z0) / dz);
  return Math.max(0, t);
}

/**
 * Computes clamped `(cx, cy, cx2, cy2)` and world corridor geometry for a `line` power.
 *
 * - If the pointer has not dragged `>= 1` cell from `(cx, cy)`, falls back to a direction
 *   perpendicular to the camera view (east at `yaw = 0`), flipping inward if pinned on the border.
 * - For `vex_tunnel` (`variableLength: true`), `(cx2, cy2)` tracks the cursor distance up to
 *   `lengthM` so players can place both tunnel mouths at any span `<= lengthM`.
 * - For corridor line powers (`terra_raise_ridge`, `rook_airstrike`, `rook_orbital_lance`,
 *   `mara_freeze`, `mara_riptide`), the corridor extends the full `lengthM` along the aimed angle,
 *   clamped cleanly to map bounds `[0, width - 1] × [0, height - 1]` (safe for `u16` wire coords).
 */
export function computeLineAim(input: LineAimInput): LineAimResult {
  const w = Math.max(1, Math.trunc(input.width));
  const h = Math.max(1, Math.trunc(input.height));
  const cx = clampCell(input.cx, w);
  const cy = clampCell(input.cy, h);
  const startX = (cx + 0.5) * CELL_SIZE;
  const startZ = (cy + 0.5) * CELL_SIZE;

  const hasPointer =
    input.aimWorldX !== null &&
    input.aimWorldZ !== null &&
    Number.isFinite(input.aimWorldX) &&
    Number.isFinite(input.aimWorldZ);
  const rawDx = hasPointer ? (input.aimWorldX as number) - startX : 0;
  const rawDz = hasPointer ? (input.aimWorldZ as number) - startZ : 0;
  const dragDistM = Math.hypot(rawDx, rawDz);
  const dragCells = dragDistM / CELL_SIZE;
  const usedDefault = !hasPointer || dragCells < 1;

  let dirX: number;
  let dirZ: number;
  if (!usedDefault && dragDistM > 1e-6) {
    dirX = rawDx / dragDistM;
    dirZ = rawDz / dragDistM;
  } else {
    const def = defaultLineDirection(input.cameraYaw);
    dirX = def.dx;
    dirZ = def.dz;
    const forwardRoom = clipRayToBox(cx, cy, dirX, dirZ, 0, w - 1, 0, h - 1, 4);
    if (forwardRoom < 0.75) {
      const reverseRoom = clipRayToBox(cx, cy, -dirX, -dirZ, 0, w - 1, 0, h - 1, 4);
      if (reverseRoom > forwardRoom) {
        dirX = -dirX;
        dirZ = -dirZ;
      }
    }
  }

  const maxCells = Math.max(1, input.lengthM / CELL_SIZE);
  const desiredCells = input.variableLength && !usedDefault ? Math.min(maxCells, Math.max(1, dragCells)) : maxCells;

  const tCells = clipRayToBox(cx, cy, dirX, dirZ, 0, w - 1, 0, h - 1, desiredCells);
  const cx2 = clampCell(Math.round(cx + dirX * tCells), w);
  const cy2 = clampCell(Math.round(cy + dirZ * tCells), h);

  let endX: number;
  let endZ: number;
  if (input.variableLength) {
    endX = (cx2 + 0.5) * CELL_SIZE;
    endZ = (cy2 + 0.5) * CELL_SIZE;
  } else {
    // Match `packages/sim/src/shapes.ts` (`lineCells`): direction comes from integer `(cx2 - cx, cy2 - cy)`,
    // falling back to `+X` when both endpoints coincide on a 1-cell border.
    let qdx = cx2 - cx;
    const qdz = cy2 - cy;
    if (qdx === 0 && qdz === 0) qdx = 1;
    const qLen = Math.hypot(qdx, qdz);
    const ux = qdx / qLen;
    const uz = qdz / qLen;
    const worldMaxX = Math.max(0.5, w * CELL_SIZE - 0.5);
    const worldMaxZ = Math.max(0.5, h * CELL_SIZE - 0.5);
    const tMetres = clipRayToBox(startX, startZ, ux, uz, 0.5, worldMaxX, 0.5, worldMaxZ, input.lengthM);
    endX = startX + ux * tMetres;
    endZ = startZ + uz * tMetres;
  }

  const spanX = endX - startX;
  const spanZ = endZ - startZ;
  const actualLengthM = Math.hypot(spanX, spanZ);
  const angleRad = actualLengthM > 1e-4 ? Math.atan2(spanZ, spanX) : Math.atan2(dirZ, dirX);

  return {
    cx,
    cy,
    cx2,
    cy2,
    startX,
    startZ,
    endX,
    endZ,
    lengthM: actualLengthM,
    widthM: Math.max(1, input.widthM),
    angleRad,
    usedDefault,
    isTunnel: input.variableLength,
  };
}

/** Validates `(cx, cy)` for `point`, `pointWithVision`, and `line` origin cells. */
export function evaluatePowerTarget(power: Power, cx: number, cy: number, opts: TargetEvalOptions): TargetEvaluation {
  if (cx < 0 || cy < 0 || cx >= opts.width || cy >= opts.height) {
    return { valid: false, reason: "Out of bounds" };
  }
  const wx = (cx + 0.5) * CELL_SIZE;
  const wz = (cy + 0.5) * CELL_SIZE;
  if (power.targeting === "pointWithVision" && opts.fogActive && opts.seesPoint && !opts.seesPoint(wx, wz)) {
    return { valid: false, reason: "Requires vision" };
  }
  if (power.rangeM > 0 && opts.inRange && !opts.inRange(wx, wz, power.rangeM)) {
    return { valid: false, reason: `Out of range (${power.rangeM}m)` };
  }
  return { valid: true, reason: null };
}

/** Builds a human-readable prompt for the floating cursor badge / HUD hint. */
export function formatPowerPrompt(
  power: Power,
  state: { dragging: boolean; valid: boolean; reason: string | null; spanM?: number; maxLengthM?: number },
): string {
  if (!state.valid && state.reason) {
    return `${power.name} · ${state.reason} · Right-click/Esc to cancel`;
  }
  if (power.targeting === "line") {
    if (state.dragging) {
      if (power.id === "vex_tunnel" && state.spanM !== undefined && state.maxLengthM !== undefined) {
        return `${power.name} · Release to place exit (${Math.round(state.spanM)}m / ${state.maxLengthM}m) · Right-click/Esc to cancel`;
      }
      return `${power.name} · Release to cast · Right-click/Esc to cancel`;
    }
    return `${power.name} · Drag to aim · Right-click/Esc to cancel`;
  }
  return `${power.name} · Left-click to cast · Right-click/Esc to cancel`;
}

// ------------------------------------------------------------------ pure controller

export type AimPointerDownResult =
  | { readonly kind: "none" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "dragging" }
  | { readonly kind: "cast"; readonly intent: CastPowerIntent };

/**
 * Pure state machine for interactive power aiming. Keeps armed slot, line-drag anchor,
 * and hover coordinates independent of DOM/Three so tests can drive every interaction.
 */
export class PowerAimController {
  private slot: number | null = null;
  private power: Power | null = null;
  private spec: PowerShapeSpec | null = null;
  private anchor: [number, number] | null = null;
  private hoverCell: [number, number] | null = null;
  private pointerWorld: [number, number] | null = null;

  get armedSlot(): number | null {
    return this.slot;
  }

  get armedPower(): Power | null {
    return this.power;
  }

  get isArmed(): boolean {
    return this.slot !== null && this.power !== null;
  }

  get isDragging(): boolean {
    return this.anchor !== null && this.power !== null;
  }

  /**
   * Called when the player clicks a power button or presses its hotkey (`Z/X/C/V`).
   * - Instant powers (`global`, `self`, `enemyBase`) disarm any prior power and return `"instant"`.
   * - Clicking the already-armed slot toggles it off (`"disarmed"`).
   * - Otherwise arms the power (`"armed"`).
   */
  arm(slot: number, power: Power): "armed" | "disarmed" | "instant" {
    if (isInstantPowerTargeting(power.targeting)) {
      this.cancel();
      return "instant";
    }
    if (this.slot === slot && !this.isDragging) {
      this.cancel();
      return "disarmed";
    }
    this.slot = slot;
    this.power = power;
    this.spec = extractPowerGeometry(power);
    this.anchor = null;
    return "armed";
  }

  /** Cancels any active drag and disarms the power. Returns `true` if a power was active. */
  cancel(): boolean {
    const wasActive = this.isArmed || this.isDragging;
    this.slot = null;
    this.power = null;
    this.spec = null;
    this.anchor = null;
    return wasActive;
  }

  /** Updates the current hovered terrain cell and continuous world pointer coordinates. */
  hover(cell: [number, number] | null, worldX: number | null, worldZ: number | null): void {
    this.hoverCell = cell;
    this.pointerWorld =
      worldX !== null && worldZ !== null && Number.isFinite(worldX) && Number.isFinite(worldZ)
        ? [worldX, worldZ]
        : cell
          ? [(cell[0] + 0.5) * CELL_SIZE, (cell[1] + 0.5) * CELL_SIZE]
          : null;
  }

  /** Handles `pointerdown` while a power is armed. */
  pointerDown(
    button: number,
    cell: [number, number] | null,
    worldX: number | null,
    worldZ: number | null,
    opts: TargetEvalOptions,
  ): AimPointerDownResult {
    if (!this.isArmed || this.slot === null || !this.power || !this.spec) return { kind: "none" };
    if (button === 2) {
      this.cancel();
      return { kind: "cancelled" };
    }
    if (button !== 0) return { kind: "none" };
    this.hover(cell, worldX, worldZ);

    if (this.spec.kind === "instant") {
      const target = resolveInstantCastCell(
        this.power.targeting,
        opts.width,
        opts.height,
        worldX ?? undefined,
        worldZ ?? undefined,
      );
      const intent: CastPowerIntent = {
        slot: this.slot,
        power: this.power,
        cx: target.cx,
        cy: target.cy,
        cx2: 0,
        cy2: 0,
      };
      this.cancel();
      return { kind: "cast", intent };
    }

    if (!cell) return { kind: "none" };
    const [cx, cy] = cell;
    const check = evaluatePowerTarget(this.power, cx, cy, opts);
    if (!check.valid) {
      return { kind: "blocked", reason: check.reason ?? "Invalid target" };
    }

    if (this.spec.kind === "line") {
      this.anchor = [cx, cy];
      return { kind: "dragging" };
    }

    const intent: CastPowerIntent = {
      slot: this.slot,
      power: this.power,
      cx,
      cy,
      cx2: cx,
      cy2: cy,
    };
    this.cancel();
    return { kind: "cast", intent };
  }

  /** Completes a `line` drag on left `pointerup` and returns the aimed `CastPowerIntent`. */
  pointerUp(
    button: number,
    worldX: number | null,
    worldZ: number | null,
    opts: TargetEvalOptions,
  ): CastPowerIntent | null {
    if (button !== 0 || !this.isDragging || this.slot === null || !this.power || !this.spec || !this.anchor) {
      return null;
    }
    if (worldX !== null && worldZ !== null && Number.isFinite(worldX) && Number.isFinite(worldZ)) {
      this.pointerWorld = [worldX, worldZ];
    }
    const aim = computeLineAim({
      cx: this.anchor[0],
      cy: this.anchor[1],
      aimWorldX: this.pointerWorld ? this.pointerWorld[0] : null,
      aimWorldZ: this.pointerWorld ? this.pointerWorld[1] : null,
      width: opts.width,
      height: opts.height,
      lengthM: this.spec.lengthM,
      widthM: this.spec.widthM,
      variableLength: this.spec.isTunnel,
      cameraYaw: opts.cameraYaw,
    });
    const intent: CastPowerIntent = {
      slot: this.slot,
      power: this.power,
      cx: aim.cx,
      cy: aim.cy,
      cx2: aim.cx2,
      cy2: aim.cy2,
    };
    this.cancel();
    return intent;
  }

  /** Computes the current frame's 3D ground preview descriptor, or `null` when nothing should be drawn. */
  describePreview(opts: TargetEvalOptions): PreviewDescriptor | null {
    if (!this.isArmed || !this.power || !this.spec || this.spec.kind === "instant") return null;

    if (this.spec.kind === "line") {
      const dragging = this.anchor !== null;
      const origin = this.anchor ?? this.hoverCell;
      if (!origin) return null;
      const check = dragging
        ? { valid: true, reason: null }
        : evaluatePowerTarget(this.power, origin[0], origin[1], opts);
      const aim = computeLineAim({
        cx: origin[0],
        cy: origin[1],
        aimWorldX: dragging && this.pointerWorld ? this.pointerWorld[0] : null,
        aimWorldZ: dragging && this.pointerWorld ? this.pointerWorld[1] : null,
        width: opts.width,
        height: opts.height,
        lengthM: this.spec.lengthM,
        widthM: this.spec.widthM,
        variableLength: this.spec.isTunnel,
        cameraYaw: opts.cameraYaw,
      });
      return {
        kind: "line",
        power: this.power,
        dragging,
        aim,
        startRadiusM: this.spec.radiusM,
        valid: check.valid,
        reason: check.reason,
        prompt: formatPowerPrompt(this.power, {
          dragging,
          valid: check.valid,
          reason: check.reason,
          spanM: aim.lengthM,
          maxLengthM: this.spec.lengthM,
        }),
      };
    }

    if (!this.hoverCell) return null;
    const [cx, cy] = this.hoverCell;
    const check = evaluatePowerTarget(this.power, cx, cy, opts);
    return {
      kind: "point",
      power: this.power,
      cx,
      cy,
      wx: (cx + 0.5) * CELL_SIZE,
      wz: (cy + 0.5) * CELL_SIZE,
      radiusM: this.spec.radiusM,
      valid: check.valid,
      reason: check.reason,
      prompt: formatPowerPrompt(this.power, {
        dragging: false,
        valid: check.valid,
        reason: check.reason,
      }),
    };
  }
}

// ------------------------------------------------------------------ Three.js terrain-conforming preview

function createRingBufferGeometry(segments: number): { geometry: BufferGeometry; positions: BufferAttribute } {
  const vertexCount = (segments + 1) * 2;
  const positions = new BufferAttribute(new Float32Array(vertexCount * 3), 3);
  positions.setUsage(DynamicDrawUsage);
  const indices: number[] = [];
  for (let i = 0; i < segments; i++) {
    const v = i * 2;
    indices.push(v, v + 1, v + 3, v, v + 3, v + 2);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", positions);
  geometry.setIndex(indices);
  return { geometry, positions };
}

function createDiscBufferGeometry(
  rings: number,
  segments: number,
): {
  geometry: BufferGeometry;
  positions: BufferAttribute;
} {
  const vertexCount = 1 + rings * (segments + 1);
  const positions = new BufferAttribute(new Float32Array(vertexCount * 3), 3);
  positions.setUsage(DynamicDrawUsage);
  const indices: number[] = [];
  for (let s = 0; s < segments; s++) {
    indices.push(0, 1 + s, 1 + s + 1);
  }
  for (let r = 1; r < rings; r++) {
    const prevBase = 1 + (r - 1) * (segments + 1);
    const curBase = 1 + r * (segments + 1);
    for (let s = 0; s < segments; s++) {
      const a = prevBase + s;
      const b = prevBase + s + 1;
      const c = curBase + s;
      const d = curBase + s + 1;
      indices.push(a, c, d, a, d, b);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", positions);
  geometry.setIndex(indices);
  return { geometry, positions };
}

function createRibbonBufferGeometry(
  lenSteps: number,
  widSteps: number,
): {
  geometry: BufferGeometry;
  positions: BufferAttribute;
} {
  const cols = widSteps + 1;
  const vertexCount = (lenSteps + 1) * cols;
  const positions = new BufferAttribute(new Float32Array(vertexCount * 3), 3);
  positions.setUsage(DynamicDrawUsage);
  const indices: number[] = [];
  for (let i = 0; i < lenSteps; i++) {
    for (let j = 0; j < widSteps; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices.push(a, c, d, a, d, b);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", positions);
  geometry.setIndex(indices);
  return { geometry, positions };
}

/** Pre-allocated chevron (`>`) ribbon mesh (6 vertices, 4 triangles). */
function createChevronBufferGeometry(): { geometry: BufferGeometry; positions: BufferAttribute } {
  const positions = new BufferAttribute(new Float32Array(6 * 3), 3);
  positions.setUsage(DynamicDrawUsage);
  // Left outer(0), left inner(1), tip outer(2), tip inner(3), right outer(4), right inner(5)
  const indices = [0, 1, 3, 0, 3, 2, 2, 3, 5, 2, 5, 4];
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", positions);
  geometry.setIndex(indices);
  return { geometry, positions };
}

/**
 * Pooled Three.js renderer for interactive 3D power targeting previews + HUD prompt banner.
 * Conforms every vertex to `groundAt(x, z)` so rings and corridors drape cleanly over cliffs.
 */
export class PowerPreviewRenderer {
  readonly group = new Group();

  private readonly primaryRing: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly primaryDisc: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly endRing: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly endDisc: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly corridorFill: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly railLeft: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly railRight: { mesh: Mesh; positions: BufferAttribute; mat: MeshBasicNodeMaterial };
  private readonly chevrons: { mesh: Mesh; positions: BufferAttribute }[] = [];
  private readonly chevronMat: MeshBasicNodeMaterial;

  private readonly tooltip: HTMLDivElement | null;
  private readonly noticeBanner: HTMLDivElement | null;
  private noticeUntilMs = 0;
  private phaseSec = 0;
  private readonly colorTmp = new Color();
  private readonly coreColorTmp = new Color();
  private readonly invalidColor = new Color(VFX.rejectFlash);

  constructor(parent: Object3D, parentEl?: HTMLElement | null) {
    this.group.name = "vfx:power-preview";
    this.group.visible = false;

    const makeMat = (opacity: number) => {
      const m = new MeshBasicNodeMaterial({
        color: FALLBACK_SIGNATURE_HEX,
        transparent: true,
        opacity,
        depthWrite: false,
        side: DoubleSide,
      });
      m.fog = false;
      return m;
    };

    const ring1 = createRingBufferGeometry(RING_SEGMENTS);
    const ring1Mat = makeMat(0.88);
    const ring1Mesh = new Mesh(ring1.geometry, ring1Mat);
    ring1Mesh.frustumCulled = false;
    ring1Mesh.renderOrder = 6;
    this.primaryRing = { mesh: ring1Mesh, positions: ring1.positions, mat: ring1Mat };

    const disc1 = createDiscBufferGeometry(DISC_RINGS, DISC_SEGMENTS);
    const disc1Mat = makeMat(0.2);
    const disc1Mesh = new Mesh(disc1.geometry, disc1Mat);
    disc1Mesh.frustumCulled = false;
    disc1Mesh.renderOrder = 5;
    this.primaryDisc = { mesh: disc1Mesh, positions: disc1.positions, mat: disc1Mat };

    const ring2 = createRingBufferGeometry(RING_SEGMENTS);
    const ring2Mat = makeMat(0.9);
    const ring2Mesh = new Mesh(ring2.geometry, ring2Mat);
    ring2Mesh.frustumCulled = false;
    ring2Mesh.renderOrder = 6;
    this.endRing = { mesh: ring2Mesh, positions: ring2.positions, mat: ring2Mat };

    const disc2 = createDiscBufferGeometry(DISC_RINGS, DISC_SEGMENTS);
    const disc2Mat = makeMat(0.24);
    const disc2Mesh = new Mesh(disc2.geometry, disc2Mat);
    disc2Mesh.frustumCulled = false;
    disc2Mesh.renderOrder = 5;
    this.endDisc = { mesh: disc2Mesh, positions: disc2.positions, mat: disc2Mat };

    const corr = createRibbonBufferGeometry(CORRIDOR_LEN_STEPS, CORRIDOR_WID_STEPS);
    const corrMat = makeMat(0.22);
    const corrMesh = new Mesh(corr.geometry, corrMat);
    corrMesh.frustumCulled = false;
    corrMesh.renderOrder = 5;
    this.corridorFill = { mesh: corrMesh, positions: corr.positions, mat: corrMat };

    const railL = createRibbonBufferGeometry(CORRIDOR_LEN_STEPS, 1);
    const railMat = makeMat(0.88);
    const railLMesh = new Mesh(railL.geometry, railMat);
    railLMesh.frustumCulled = false;
    railLMesh.renderOrder = 6;
    this.railLeft = { mesh: railLMesh, positions: railL.positions, mat: railMat };

    const railR = createRibbonBufferGeometry(CORRIDOR_LEN_STEPS, 1);
    const railRMesh = new Mesh(railR.geometry, railMat);
    railRMesh.frustumCulled = false;
    railRMesh.renderOrder = 6;
    this.railRight = { mesh: railRMesh, positions: railR.positions, mat: railMat };

    this.chevronMat = makeMat(0.92);
    for (let i = 0; i < CHEVRON_COUNT; i++) {
      const chev = createChevronBufferGeometry();
      const mesh = new Mesh(chev.geometry, this.chevronMat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 7;
      this.chevrons.push({ mesh, positions: chev.positions });
      this.group.add(mesh);
    }

    this.group.add(ring1Mesh, disc1Mesh, ring2Mesh, disc2Mesh, corrMesh, railLMesh, railRMesh);
    parent.add(this.group);

    if (typeof document !== "undefined") {
      const host = parentEl ?? document.body;
      const tip = document.createElement("div");
      tip.className = "fl-power-aim-tooltip";
      Object.assign(tip.style, {
        position: "fixed",
        zIndex: "22",
        pointerEvents: "none",
        padding: "5px 10px",
        borderRadius: "6px",
        font: "700 12px/1.35 system-ui, -apple-system, 'Segoe UI', sans-serif",
        whiteSpace: "nowrap",
        boxShadow: "0 4px 14px rgb(0 0 0 / 55%)",
        display: "none",
      });
      host.appendChild(tip);
      this.tooltip = tip;

      const banner = document.createElement("div");
      banner.className = "fl-power-cast-banner";
      Object.assign(banner.style, {
        position: "fixed",
        left: "50%",
        bottom: "76px",
        transform: "translateX(-50%)",
        zIndex: "22",
        pointerEvents: "none",
        padding: "6px 14px",
        borderRadius: "999px",
        background: "rgb(14 20 34 / 92%)",
        border: `1.5px solid ${UI.accent}`,
        color: UI.text,
        font: "700 12.5px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
        whiteSpace: "nowrap",
        boxShadow: "0 6px 18px rgb(0 0 0 / 50%)",
        display: "none",
      });
      host.appendChild(banner);
      this.noticeBanner = banner;
    } else {
      this.tooltip = null;
      this.noticeBanner = null;
    }
  }

  /** Shows a short floating HUD confirmation pill (e.g. for instant `global` / `enemyBase` casts). */
  flashNotice(text: string, borderHex: string, nowMs: number, durationMs = 1700): void {
    if (!this.noticeBanner) return;
    this.noticeBanner.textContent = text;
    this.noticeBanner.style.borderColor = borderHex;
    this.noticeBanner.style.display = "block";
    this.noticeUntilMs = nowMs + durationMs;
  }

  hide(): void {
    this.group.visible = false;
    if (this.tooltip) this.tooltip.style.display = "none";
  }

  /** Updates the 3D preview meshes and HUD prompt for the current frame. */
  update(
    preview: PreviewDescriptor | null,
    groundAt: GroundSampler,
    dt: number,
    nowMs: number,
    cursorX: number,
    cursorY: number,
    reducedMotion: boolean,
  ): void {
    if (this.noticeBanner && this.noticeUntilMs > 0 && nowMs >= this.noticeUntilMs) {
      this.noticeBanner.style.display = "none";
      this.noticeUntilMs = 0;
    }

    if (!preview) {
      this.hide();
      return;
    }

    if (!reducedMotion && dt > 0 && Number.isFinite(dt)) {
      this.phaseSec += dt;
    }

    this.group.visible = true;
    const { signature, core } = leaderPreviewColors(preview.power.leader);
    if (preview.valid) {
      this.colorTmp.set(signature);
      this.coreColorTmp.set(core);
    } else {
      this.colorTmp.copy(this.invalidColor);
      this.coreColorTmp.copy(this.invalidColor);
    }

    const pulse = reducedMotion ? 1 : 0.9 + 0.1 * Math.sin(this.phaseSec * 5);

    if (preview.kind === "point") {
      const r = Math.max(1, preview.radiusM);
      const thickness = Math.min(0.65, Math.max(0.28, r * 0.055));
      this.writeRing(this.primaryRing.positions, preview.wx, preview.wz, Math.max(0.2, r - thickness), r, groundAt);
      this.writeDisc(this.primaryDisc.positions, preview.wx, preview.wz, Math.max(0.2, r - thickness * 0.5), groundAt);

      this.primaryRing.mat.color.copy(this.colorTmp);
      this.primaryRing.mat.opacity = (preview.valid ? 0.88 : 0.58) * pulse;
      this.primaryDisc.mat.color.copy(this.colorTmp);
      this.primaryDisc.mat.opacity = preview.valid ? 0.2 : 0.13;

      this.primaryRing.mesh.visible = true;
      this.primaryDisc.mesh.visible = true;
      this.endRing.mesh.visible = false;
      this.endDisc.mesh.visible = false;
      this.corridorFill.mesh.visible = false;
      this.railLeft.mesh.visible = false;
      this.railRight.mesh.visible = false;
      for (const chev of this.chevrons) chev.mesh.visible = false;
    } else {
      const { aim, dragging, startRadiusM } = preview;
      const subtle = !dragging ? 0.72 : 1;
      const sr = Math.max(1.4, startRadiusM);
      const sThick = Math.max(0.28, sr * 0.18);
      this.writeRing(this.primaryRing.positions, aim.startX, aim.startZ, Math.max(0.2, sr - sThick), sr, groundAt);
      this.primaryRing.mat.color.copy(this.colorTmp);
      this.primaryRing.mat.opacity = (preview.valid ? 0.86 : 0.55) * subtle * pulse;
      this.primaryRing.mesh.visible = true;

      if (aim.isTunnel) {
        this.writeDisc(this.primaryDisc.positions, aim.startX, aim.startZ, Math.max(0.2, sr - sThick * 0.5), groundAt);
        this.primaryDisc.mat.color.copy(this.colorTmp);
        this.primaryDisc.mat.opacity = (preview.valid ? 0.26 : 0.12) * subtle;
        this.primaryDisc.mesh.visible = true;

        this.writeRing(this.endRing.positions, aim.endX, aim.endZ, Math.max(0.2, sr - sThick), sr, groundAt);
        this.writeDisc(this.endDisc.positions, aim.endX, aim.endZ, Math.max(0.2, sr - sThick * 0.5), groundAt);
        this.endRing.mat.color.copy(preview.valid ? this.coreColorTmp : this.colorTmp);
        this.endRing.mat.opacity = (preview.valid ? 0.92 : 0.5) * subtle * pulse;
        this.endDisc.mat.color.copy(this.colorTmp);
        this.endDisc.mat.opacity = (preview.valid ? 0.28 : 0.12) * subtle;
        this.endRing.mesh.visible = aim.lengthM >= 1;
        this.endDisc.mesh.visible = aim.lengthM >= 1;
      } else {
        this.primaryDisc.mesh.visible = false;
        this.endRing.mesh.visible = false;
        this.endDisc.mesh.visible = false;
      }

      if (aim.lengthM >= 0.5) {
        const halfW = aim.widthM * 0.5;
        const railW = Math.min(0.45, Math.max(0.22, aim.widthM * 0.08));
        this.writeCorridor(
          this.corridorFill.positions,
          aim.startX,
          aim.startZ,
          aim.endX,
          aim.endZ,
          -halfW,
          halfW,
          CORRIDOR_WID_STEPS,
          FILL_LIFT,
          groundAt,
        );
        this.writeCorridor(
          this.railLeft.positions,
          aim.startX,
          aim.startZ,
          aim.endX,
          aim.endZ,
          -halfW - railW * 0.5,
          -halfW + railW * 0.5,
          1,
          RING_LIFT,
          groundAt,
        );
        this.writeCorridor(
          this.railRight.positions,
          aim.startX,
          aim.startZ,
          aim.endX,
          aim.endZ,
          halfW - railW * 0.5,
          halfW + railW * 0.5,
          1,
          RING_LIFT,
          groundAt,
        );
        this.corridorFill.mat.color.copy(this.colorTmp);
        this.corridorFill.mat.opacity = (preview.valid ? 0.22 : 0.12) * subtle;
        this.railLeft.mat.color.copy(this.colorTmp);
        this.railLeft.mat.opacity = (preview.valid ? 0.88 : 0.52) * subtle;

        this.corridorFill.mesh.visible = true;
        this.railLeft.mesh.visible = true;
        this.railRight.mesh.visible = true;

        this.chevronMat.color.copy(preview.valid ? this.coreColorTmp : this.colorTmp);
        this.chevronMat.opacity = (preview.valid ? 0.92 : 0.5) * subtle;
        const march = reducedMotion ? 0 : (this.phaseSec * 0.65) % 1;
        const chevHalfW = Math.min(2.6, Math.max(0.75, halfW * 0.62));
        const chevDepth = Math.min(2.2, Math.max(0.75, chevHalfW * 0.85));
        const chevStroke = Math.max(0.28, chevDepth * 0.34);
        for (let i = 0; i < this.chevrons.length; i++) {
          const chev = this.chevrons[i];
          if (!chev) continue;
          const frac = 0.2 + (((i + march) / this.chevrons.length) % 1) * 0.72;
          if (aim.lengthM < (i + 1) * 3) {
            chev.mesh.visible = false;
            continue;
          }
          this.writeChevron(
            chev.positions,
            aim.startX,
            aim.startZ,
            aim.endX,
            aim.endZ,
            frac,
            chevHalfW,
            chevDepth,
            chevStroke,
            groundAt,
          );
          chev.mesh.visible = true;
        }
      } else {
        this.corridorFill.mesh.visible = false;
        this.railLeft.mesh.visible = false;
        this.railRight.mesh.visible = false;
        for (const chev of this.chevrons) chev.mesh.visible = false;
      }
    }

    if (this.tooltip) {
      this.tooltip.textContent = preview.prompt;
      this.tooltip.style.display = "block";
      this.tooltip.style.left = `${Math.round(cursorX + 18)}px`;
      this.tooltip.style.top = `${Math.round(cursorY - 16)}px`;
      this.tooltip.style.background = preview.valid ? "rgb(14 22 38 / 92%)" : "rgb(66 16 18 / 94%)";
      this.tooltip.style.color = preview.valid ? UI.text : "#ffd2d2";
      this.tooltip.style.border = `1.5px solid ${preview.valid ? signature : VFX.rejectFlash}`;
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const part of [
      this.primaryRing,
      this.primaryDisc,
      this.endRing,
      this.endDisc,
      this.corridorFill,
      this.railLeft,
    ]) {
      part.mesh.geometry.dispose();
      part.mat.dispose();
    }
    this.railRight.mesh.geometry.dispose();
    for (const chev of this.chevrons) chev.mesh.geometry.dispose();
    this.chevronMat.dispose();
    this.tooltip?.remove();
    this.noticeBanner?.remove();
  }

  private writeRing(
    attr: BufferAttribute,
    cx: number,
    cz: number,
    innerR: number,
    outerR: number,
    groundAt: GroundSampler,
  ): void {
    const arr = attr.array as Float32Array;
    const { cos, sin } = RING_LUT;
    for (let i = 0; i <= RING_SEGMENTS; i++) {
      const c = cos[i] as number;
      const s = sin[i] as number;
      const ix = cx + c * innerR;
      const iz = cz + s * innerR;
      const ox = cx + c * outerR;
      const oz = cz + s * outerR;
      const base = i * 6;
      arr[base] = ix;
      arr[base + 1] = groundAt(ix, iz) + RING_LIFT;
      arr[base + 2] = iz;
      arr[base + 3] = ox;
      arr[base + 4] = groundAt(ox, oz) + RING_LIFT;
      arr[base + 5] = oz;
    }
    attr.needsUpdate = true;
  }

  private writeDisc(attr: BufferAttribute, cx: number, cz: number, radius: number, groundAt: GroundSampler): void {
    const arr = attr.array as Float32Array;
    arr[0] = cx;
    arr[1] = groundAt(cx, cz) + FILL_LIFT;
    arr[2] = cz;
    const { cos, sin } = DISC_LUT;
    let offset = 3;
    for (let r = 1; r <= DISC_RINGS; r++) {
      const rr = (r / DISC_RINGS) * radius;
      for (let s = 0; s <= DISC_SEGMENTS; s++) {
        const vx = cx + (cos[s] as number) * rr;
        const vz = cz + (sin[s] as number) * rr;
        arr[offset] = vx;
        arr[offset + 1] = groundAt(vx, vz) + FILL_LIFT;
        arr[offset + 2] = vz;
        offset += 3;
      }
    }
    attr.needsUpdate = true;
  }

  private writeCorridor(
    attr: BufferAttribute,
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    offMin: number,
    offMax: number,
    widSteps: number,
    lift: number,
    groundAt: GroundSampler,
  ): void {
    const arr = attr.array as Float32Array;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.max(1e-5, Math.hypot(dx, dz));
    const nx = -dz / len;
    const nz = dx / len;
    let offset = 0;
    for (let i = 0; i <= CORRIDOR_LEN_STEPS; i++) {
      const t = i / CORRIDOR_LEN_STEPS;
      const bx = x0 + dx * t;
      const bz = z0 + dz * t;
      for (let j = 0; j <= widSteps; j++) {
        const u = j / widSteps;
        const side = offMin + (offMax - offMin) * u;
        const vx = bx + nx * side;
        const vz = bz + nz * side;
        arr[offset] = vx;
        arr[offset + 1] = groundAt(vx, vz) + lift;
        arr[offset + 2] = vz;
        offset += 3;
      }
    }
    attr.needsUpdate = true;
  }

  private writeChevron(
    attr: BufferAttribute,
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    frac: number,
    halfW: number,
    depth: number,
    stroke: number,
    groundAt: GroundSampler,
  ): void {
    const arr = attr.array as Float32Array;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.max(1e-5, Math.hypot(dx, dz));
    const ux = dx / len;
    const uz = dz / len;
    const nx = -uz;
    const nz = ux;

    const tipX = x0 + dx * frac;
    const tipZ = z0 + dz * frac;
    const setV = (idx: number, along: number, side: number) => {
      const vx = tipX + ux * along + nx * side;
      const vz = tipZ + uz * along + nz * side;
      const o = idx * 3;
      arr[o] = vx;
      arr[o + 1] = groundAt(vx, vz) + CHEVRON_LIFT;
      arr[o + 2] = vz;
    };

    setV(0, -depth, -halfW);
    setV(1, -depth - stroke, -halfW);
    setV(2, 0, 0);
    setV(3, -stroke * 1.25, 0);
    setV(4, -depth, halfW);
    setV(5, -depth - stroke, halfW);
    attr.needsUpdate = true;
  }
}
