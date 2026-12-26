/**
 * DOM wiring for selection, control groups and orders (FL-030). All decisions are delegated to the
 * pure modules next to this file; this class only translates events and sends protocol commands
 * through the SimClient (never touching sim state directly).
 *
 * Mouse:  LMB click = select (shift toggles, ctrl or double-click = all of that type on screen),
 *         LMB drag = box select (shift adds), RMB = smart order (ctrl+RMB = attack-move).
 * Keys:   1–9 recall (double-tap centres), Ctrl+1–9 assign, Shift+1–9 add, ` = whole army,
 *         A = arm Attack-Move (LMB issues Attack-Move / Attack, RMB or Esc cancels),
 *         H = stop, R / L / T = terraform brush (LMB applies, RMB / Esc cancels).
 */
import { UI } from "@faultline/art-tokens";
import { CommandKind, NO_UNIT } from "@faultline/protocol";
import { EntityType, SNAPSHOT_INTS, TICK_MS } from "@faultline/sim";
import { Matrix4, type PerspectiveCamera, type Scene, Vector3 } from "three/webgpu";
import type { RtsCamera } from "../camera.ts";
import type { SimClient, WorldInfo } from "../sim-client.ts";
import { CELL_SIZE, LEVEL_HEIGHT } from "../terrain-mesh.ts";
import { ControlGroups, DoubleTap } from "./control-groups.ts";
import { type HeightGrid, pickGround } from "./ground-pick.ts";
import { Action, DEFAULT_KEYBINDS, GroupVerb, groupVerb, isAttackMoveModifier, keyAction } from "./keybinds.ts";
import { buildOrderCommands, buildStopCommands, type OrderTarget, resolveSmartOrder, SmartOrder } from "./orders.ts";
import { SelectionOverlay } from "./overlay.ts";
import {
  boxSelect,
  createEntityTable,
  type EntityTable,
  fillEntityTable,
  isMobile,
  normalizeRect,
  pickAt,
  projectPoints,
  Selection,
  selectTypeOnScreen,
} from "./selection.ts";

const DRAG_THRESHOLD_PX = 5;
const BRUSH_RADIUS = 1;
/** Entities are picked by a point this high above the ground (roughly their visual centre). */
const PICK_HEIGHT = 0.8;
const MAX_LEVEL = 255;

export const ATTACK_MOVE_PROMPT = "A-MOVE: Click target · Right-click/Esc to cancel";

export interface InputDeps {
  canvas: HTMLCanvasElement;
  camera: PerspectiveCamera;
  rts: RtsCamera;
  sim: SimClient;
  info: WorldInfo;
  localPlayer: number;
  scene: Scene;
  keybinds?: Readonly<Record<string, Action>>;
  /** False while orders are dropped: then none is sent, marked or acknowledged. */
  canCommand?: () => boolean;
  /** True while a leader power is armed or being dragged: suppresses selection and unit orders. */
  isPowerActive?: () => boolean;
  onSelect?: (count: number) => void;
  onOrder?: (order: SmartOrder) => void;
  onTerraform?: (mode: "raise" | "lower" | "ramp") => void;
  onTerraformModeChange?: (mode: "off" | "raise" | "lower" | "ramp") => void;
  onAttackMoveArmedChange?: (armed: boolean) => void;
}

export class InputController {
  readonly selection = new Selection();
  readonly groups = new ControlGroups();
  /** Duration of the last selection query (projection + hit test), ms. */
  lastSelectMs = 0;
  /** Commands sent so far (for the HUD / tests). */
  ordersSent = 0;

  private _terraformMode: "off" | "raise" | "lower" | "ramp" = "off";
  private _attackMoveArmed = false;
  private promptEl: HTMLElement | null = null;

  /** Armed terraform brush mode: "off", "raise" (+1), "lower" (-1), or "ramp" (0). */
  get terraformMode(): "off" | "raise" | "lower" | "ramp" {
    return this._terraformMode;
  }

  set terraformMode(mode: "off" | "raise" | "lower" | "ramp") {
    this._terraformMode = mode;
    if (mode !== "off" && this._attackMoveArmed) {
      this.disarmAttackMove();
    }
  }

  /** True while classic `A + Left-Click` Attack-Move targeting is armed. */
  get attackMoveArmed(): boolean {
    return this._attackMoveArmed;
  }

  /** Active Attack-Move HUD prompt string when armed, or `null` otherwise. */
  get attackMovePrompt(): string | null {
    return this._attackMoveArmed ? ATTACK_MOVE_PROMPT : null;
  }

  /** Optional HUD prompt banner element (can be docked into `SelectionBar`). */
  get promptElement(): HTMLElement | null {
    return this.promptEl;
  }

  /** Numeric delta for the armed terraform brush (+1 raise, -1 lower, 0 ramp/off). */
  get terraformDelta(): number {
    return this.terraformMode === "raise" ? 1 : this.terraformMode === "lower" ? -1 : 0;
  }

  get terraformActive(): boolean {
    return this.terraformMode !== "off";
  }

  private readonly d: InputDeps;
  private readonly overlay: SelectionOverlay;
  private readonly cur: EntityTable = createEntityTable();
  private readonly prev: EntityTable = createEntityTable();
  private curTick = -1;
  private fogVersion = -1;
  private readonly shown = new Int32Array(SNAPSHOT_INTS);
  private screen = new Float32Array(0);
  private readonly viewProj = new Matrix4();
  private readonly grid: HeightGrid;
  private readonly keyTap = new DoubleTap();
  private readonly clickTap = new DoubleTap();
  private drag: { x: number; y: number; active: boolean } | null = null;
  private readonly v = new Vector3();
  private binds: Readonly<Record<string, Action>>;

  constructor(deps: InputDeps) {
    this.d = deps;
    this.binds = deps.keybinds ?? DEFAULT_KEYBINDS;
    this.overlay = new SelectionOverlay(deps.scene, undefined, this.groundAt);
    const { info, sim } = deps;
    this.grid = {
      width: info.width,
      height: info.height,
      cellSize: CELL_SIZE,
      maxTop: MAX_LEVEL * LEVEL_HEIGHT,
      topAt: (cx, cy) => sim.heights[cy * info.width + cx] * LEVEL_HEIGHT,
    };
    if (typeof document !== "undefined" && document.body) {
      const prompt = document.createElement("div");
      prompt.id = "attack-move-prompt";
      prompt.textContent = ATTACK_MOVE_PROMPT;
      Object.assign(prompt.style, {
        position: "fixed",
        bottom: "148px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "21",
        display: "none",
        padding: "4px 11px",
        borderRadius: "999px",
        border: `1px solid ${UI.accent}`,
        background: "rgb(15 20 32 / 92%)",
        color: UI.accent,
        font: "700 12px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
        pointerEvents: "none",
        whiteSpace: "nowrap",
      });
      document.body.appendChild(prompt);
      this.promptEl = prompt;
    }
    this.selection.onChange = () => {
      if (!this._attackMoveArmed) return;
      if (this.selection.size === 0) {
        this.disarmAttackMove();
        return;
      }
      this.refreshTables();
      if (this.selectedMobile().length === 0) {
        this.disarmAttackMove();
      }
    };
    const c = deps.canvas;
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    c.addEventListener("pointermove", (e) => this.onPointerMove(e));
    c.addEventListener("pointerup", (e) => this.onPointerUp(e));
    window.addEventListener("keydown", (e) => this.onKeyDown(e));
    window.addEventListener("blur", () => this.cancelDrag());
  }

  // ---------------------------------------------------------------- per frame

  update(dt: number, reducedMotion = false): void {
    this.refreshTables();
    const { cur, prev } = this;
    const me = this.d.localPlayer;
    this.selection.retain((id) => {
      const r = cur.row[id];
      return r >= 0 && cur.owner[r] === me;
    });
    if (
      this._attackMoveArmed &&
      (this.d.isPowerActive?.() || this.terraformActive || !this.canCommand() || this.selectedMobile().length === 0)
    ) {
      this.disarmAttackMove();
    }
    const ids = this.selection.ids;
    const alpha = Math.min(1, Math.max(0, (performance.now() - this.d.sim.curTime) / TICK_MS));
    this.overlay.setRings(ids.length, (i, out) => {
      const r = cur.row[ids[i]];
      if (r < 0) return false;
      let x = cur.pos[r * 3];
      let z = cur.pos[r * 3 + 2];
      const pr = prev.row[ids[i]];
      if (pr >= 0) {
        x = prev.pos[pr * 3] + (x - prev.pos[pr * 3]) * alpha;
        z = prev.pos[pr * 3 + 2] + (z - prev.pos[pr * 3 + 2]) * alpha;
      }
      out[0] = x;
      out[1] = this.groundAt(x, z);
      out[2] = z;
      out[3] = cur.type[r];
      return true;
    });
    this.overlay.update(dt, reducedMotion);
  }

  private groundAt = (x: number, z: number): number => {
    const { width, height } = this.d.info;
    const cx = Math.min(width - 1, Math.max(0, Math.floor(x / CELL_SIZE)));
    const cz = Math.min(height - 1, Math.max(0, Math.floor(z / CELL_SIZE)));
    return this.d.sim.heights[cz * width + cx] * LEVEL_HEIGHT;
  };

  private refreshTables(): void {
    const { sim } = this.d;
    if (sim.cur[0] === this.curTick && sim.fog.version === this.fogVersion) return;
    this.curTick = sim.cur[0];
    this.fogVersion = sim.fog.version;
    fillEntityTable(this.prev, sim.prev, this.groundAt);
    // What fog hides cannot be picked or targeted.
    fillEntityTable(this.cur, sim.fog.filter(sim.cur, this.shown), this.groundAt);
  }

  // ---------------------------------------------------------------- queries

  /** Projects every entity to canvas pixels (into this.screen) and returns the canvas size. */
  private project(): { w: number; h: number } {
    this.refreshTables();
    const { camera, canvas } = this.d;
    camera.updateMatrixWorld();
    this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const t = this.cur;
    if (this.screen.length < t.count * 2) this.screen = new Float32Array(Math.max(t.count * 2, 1024));
    // Pick against a point above the ground (unit centre), not the footprint.
    for (let i = 0; i < t.count; i++) t.pos[i * 3 + 1] += PICK_HEIGHT;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    projectPoints(this.viewProj.elements, t.pos, t.count, w, h, this.screen);
    for (let i = 0; i < t.count; i++) t.pos[i * 3 + 1] -= PICK_HEIGHT;
    return { w, h };
  }

  private local(e: { clientX: number; clientY: number }): [number, number] {
    const r = this.d.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private pickScale(): number {
    return Math.min(2.5, Math.max(0.5, 95 / this.d.rts.distance));
  }

  /** Ground point under a canvas pixel, via ray → heightfield. */
  groundUnder(px: number, py: number): { x: number; y: number; z: number; cx: number; cy: number } | null {
    const { camera, canvas } = this.d;
    camera.updateMatrixWorld();
    const ndcX = (px / canvas.clientWidth) * 2 - 1;
    const ndcY = -(py / canvas.clientHeight) * 2 + 1;
    const o = camera.position;
    const dir = this.v.set(ndcX, ndcY, 0.5).unproject(camera).sub(o).normalize();
    return pickGround(o.x, o.y, o.z, dir.x, dir.y, dir.z, this.grid);
  }

  /** Selects like a click at canvas pixel (px, py). Exposed for tests / automation. */
  clickSelect(px: number, py: number, mods: { shift: boolean; ctrl: boolean; double: boolean }): void {
    const t0 = performance.now();
    const { w, h } = this.project();
    const me = this.d.localPlayer;
    const row = pickAt(this.cur, this.screen, px, py, this.pickScale(), me);
    if (row < 0) {
      if (!mods.shift) this.selection.clear();
    } else if (mods.ctrl || mods.double) {
      const ids = selectTypeOnScreen(this.cur, this.screen, this.cur.type[row], me, w, h);
      if (mods.shift) this.selection.addAll(ids);
      else this.selection.set(ids);
    } else if (mods.shift) this.selection.toggle(this.cur.id[row]);
    else this.selection.set([this.cur.id[row]]);
    this.lastSelectMs = performance.now() - t0;
    if (this.selection.size > 0) this.d.onSelect?.(this.selection.size);
  }

  /** Updates active keybindings live (Settings panel rebinding). */
  setKeybinds(binds: Readonly<Record<string, Action>>): void {
    this.binds = binds;
  }

  /** Box-selects a canvas-pixel rectangle. Exposed for tests / automation. */
  boxSelectRect(x0: number, y0: number, x1: number, y1: number, add: boolean): void {
    const t0 = performance.now();
    this.project();
    const ids = boxSelect(this.cur, this.screen, normalizeRect(x0, y0, x1, y1), this.d.localPlayer);
    if (add) this.selection.addAll(ids);
    else this.selection.set(ids);
    this.lastSelectMs = performance.now() - t0;
    if (this.selection.size > 0) this.d.onSelect?.(this.selection.size);
  }

  /** Smart order at a canvas pixel. Returns the order kind issued. */
  orderAt(px: number, py: number, attackMove: boolean): SmartOrder {
    const units = this.selectedMobile();
    if (units.length === 0 || !this.canCommand()) return SmartOrder.None;
    this.project();
    const row = pickAt(this.cur, this.screen, px, py, this.pickScale());
    const ground = this.groundUnder(px, py);
    const t = this.cur;
    const target: OrderTarget =
      row >= 0
        ? { entity: t.id[row], entityOwner: t.owner[row], x: t.pos[row * 3], z: t.pos[row * 3 + 2] }
        : ground
          ? { entity: -1, entityOwner: -1, x: ground.x, z: ground.z }
          : { entity: -1, entityOwner: -1, x: Number.NaN, z: Number.NaN };
    if (!Number.isFinite(target.x)) return SmartOrder.None;
    const me = this.d.localPlayer;
    const order = resolveSmartOrder(target, attackMove, (owner) => owner !== me);
    const cmds = buildOrderCommands(order, me, units, target, (id) => t.type[t.row[id]] === EntityType.Unit);
    this.d.sim.send(cmds);
    this.ordersSent += cmds.length;
    this.overlay.marker(target.x, this.groundAt(target.x, target.z), target.z, order);
    this.d.onOrder?.(order);
    return order;
  }

  /** Arms classic `A + Left-Click` Attack-Move targeting when mobile units are selected. */
  armAttackMove(): boolean {
    if (this.d.isPowerActive?.() || this.terraformActive || !this.canCommand()) return false;
    this.refreshTables();
    if (this.selectedMobile().length === 0) return false;
    if (this._attackMoveArmed) return true;
    this._attackMoveArmed = true;
    this.cancelDrag();
    this.syncAttackMoveUi();
    this.d.onAttackMoveArmedChange?.(true);
    return true;
  }

  /** Disarms `A + Left-Click` Attack-Move targeting and restores the cursor/prompt. */
  disarmAttackMove(): boolean {
    if (!this._attackMoveArmed) return false;
    this._attackMoveArmed = false;
    this.syncAttackMoveUi();
    this.d.onAttackMoveArmedChange?.(false);
    return true;
  }

  /** Recalls control group `group` (`1..9`), optionally centring the camera on its live members. */
  recallGroup(group: number, center = false): number[] {
    this.refreshTables();
    const ids = this.groups.recall(group, this.alive);
    if (ids.length === 0) return ids;
    this.selection.set(ids);
    this.d.onSelect?.(this.selection.size);
    if (center) this.centerOn(ids);
    return ids;
  }

  private syncAttackMoveUi(): void {
    if (this.promptEl) {
      this.promptEl.style.display = this._attackMoveArmed ? "block" : "none";
    }
    if (this._attackMoveArmed) {
      this.d.canvas.style.cursor = "crosshair";
    } else if (!this.d.isPowerActive?.()) {
      this.d.canvas.style.cursor = "";
    }
  }

  private canCommand(): boolean {
    return this.d.canCommand?.() ?? true;
  }

  private selectedMobile(): number[] {
    const t = this.cur;
    return this.selection.ids.filter((id) => {
      const r = t.row[id];
      return r >= 0 && t.owner[r] === this.d.localPlayer && isMobile(t.type[r]);
    });
  }

  private alive = (id: number): boolean => {
    const r = this.cur.row[id];
    return r >= 0 && this.cur.owner[r] === this.d.localPlayer;
  };

  // ---------------------------------------------------------------- pointer

  private onPointerDown(e: PointerEvent): void {
    if (this.d.isPowerActive?.()) {
      this.disarmAttackMove();
      this.cancelDrag();
      return;
    }
    if (e.button === 2) {
      if (this.terraformActive) {
        this.terraformMode = "off";
        this.d.onTerraformModeChange?.("off");
        return;
      }
      if (this._attackMoveArmed) {
        this.disarmAttackMove();
        if (isAttackMoveModifier(e)) {
          const [x, y] = this.local(e);
          this.orderAt(x, y, true);
        }
        return;
      }
      const [x, y] = this.local(e);
      this.orderAt(x, y, isAttackMoveModifier(e));
      return;
    }
    if (e.button !== 0) return;
    const [x, y] = this.local(e);
    if (this._attackMoveArmed) {
      this.disarmAttackMove();
      this.cancelDrag();
      this.orderAt(x, y, true);
      return;
    }
    if (this.terraformActive) {
      this.terraform(x, y);
      return;
    }
    this.drag = { x, y, active: false };
    this.d.canvas.setPointerCapture(e.pointerId);
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.d.isPowerActive?.()) {
      this.disarmAttackMove();
      this.cancelDrag();
      return;
    }
    const drag = this.drag;
    if (!drag) return;
    const [x, y] = this.local(e);
    if (!drag.active && Math.hypot(x - drag.x, y - drag.y) >= DRAG_THRESHOLD_PX) drag.active = true;
    if (drag.active) {
      const r = this.d.canvas.getBoundingClientRect();
      this.overlay.showBox(drag.x + r.left, drag.y + r.top, e.clientX, e.clientY);
    }
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.d.isPowerActive?.()) {
      this.disarmAttackMove();
      this.cancelDrag();
      return;
    }
    if (e.button !== 0 || !this.drag) return;
    const drag = this.drag;
    this.cancelDrag();
    const [x, y] = this.local(e);
    if (drag.active) {
      this.boxSelectRect(drag.x, drag.y, x, y, e.shiftKey);
      this.clickTap.reset();
      return;
    }
    const double = this.clickTap.tap("click", performance.now(), x, y);
    this.clickSelect(x, y, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, double });
  }

  cancelDrag(): void {
    this.drag = null;
    this.overlay.hideBox();
  }

  private terraform(px: number, py: number): void {
    if (!this.canCommand()) return;
    const hit = this.groundUnder(px, py);
    if (!hit) return;
    const t = this.cur;
    const dozer = this.selection.ids.find((id) => t.row[id] >= 0 && t.type[t.row[id]] === EntityType.Dozer);
    if (this.terraformMode !== "off") this.d.onTerraform?.(this.terraformMode);
    this.d.sim.send([
      {
        kind: CommandKind.Terraform,
        player: this.d.localPlayer,
        unit: dozer ?? NO_UNIT,
        cx: hit.cx,
        cy: hit.cy,
        radius: BRUSH_RADIUS,
        delta: this.terraformDelta,
      },
    ]);
  }

  // ---------------------------------------------------------------- keys

  private onKeyDown(e: KeyboardEvent): void {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (typeof HTMLSelectElement !== "undefined" && e.target instanceof HTMLSelectElement) return;
    const { action, group } = keyAction(e.code, this.binds);
    switch (action) {
      case Action.AttackMove: {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        this.armAttackMove();
        return;
      }
      case Action.Group: {
        e.preventDefault();
        if (e.repeat) return;
        this.refreshTables();
        const verb = groupVerb(e);
        if (verb === GroupVerb.Assign) this.groups.assign(group, this.selection.ids);
        else if (verb === GroupVerb.Add) this.groups.add(group, this.selection.ids);
        else this.recallGroup(group, this.keyTap.tap(e.code, performance.now()));
        return;
      }
      case Action.SelectArmy: {
        this.refreshTables();
        const t = this.cur;
        const ids: number[] = [];
        for (let i = 0; i < t.count; i++)
          if (t.owner[i] === this.d.localPlayer && isMobile(t.type[i])) ids.push(t.id[i]);
        this.selection.set(ids);
        return;
      }
      case Action.Stop: {
        if (e.ctrlKey || e.metaKey || e.altKey || !this.canCommand()) return;
        this.refreshTables();
        const cmds = buildStopCommands(this.d.localPlayer, this.selectedMobile());
        if (cmds.length) this.d.sim.send(cmds);
        this.ordersSent += cmds.length;
        return;
      }
      case Action.TerraformRaise:
      case Action.TerraformLower:
      case Action.TerraformRamp:
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        this.terraformMode =
          action === Action.TerraformRaise ? "raise" : action === Action.TerraformLower ? "lower" : "ramp";
        this.d.onTerraformModeChange?.(this.terraformMode);
        return;
      case Action.Cancel:
        if (this.d.isPowerActive?.()) {
          this.disarmAttackMove();
          this.cancelDrag();
          return;
        }
        if (this._attackMoveArmed) {
          this.disarmAttackMove();
        } else if (this.terraformActive) {
          this.terraformMode = "off";
          this.d.onTerraformModeChange?.("off");
        } else this.selection.clear();
        this.cancelDrag();
        return;
    }
  }

  private centerOn(ids: readonly number[]): void {
    const t = this.cur;
    let sx = 0;
    let sz = 0;
    let n = 0;
    for (const id of ids) {
      const r = t.row[id];
      if (r < 0) continue;
      sx += t.pos[r * 3];
      sz += t.pos[r * 3 + 2];
      n++;
    }
    if (n > 0) this.d.rts.centerOn(sx / n, sz / n);
  }
}
