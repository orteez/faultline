import { CommandKind, decodeCommand, encodeCommand } from "@faultline/protocol";
import { EntityType, FLAG_ATTACK_MOVE } from "@faultline/sim";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTACK_MOVE_PROMPT, InputController, type InputDeps } from "../src/input/controller.ts";
import {
  buildOrderCommands,
  buildStopCommands,
  type OrderTarget,
  resolveSmartOrder,
  SmartOrder,
  toQ16,
  UNITS_PER_ORDER,
} from "../src/input/orders.ts";
import { MARKER_COLORS, MARKER_LIFE_S, markerFrameState, SelectionOverlay } from "../src/input/overlay.ts";
import { makeSnapshot } from "./helpers.ts";

const ground: OrderTarget = { entity: -1, entityOwner: -1, x: 10.5, z: 20 };
const enemy: OrderTarget = { entity: 42, entityOwner: 1, x: 30, z: 40 };
const friend: OrderTarget = { entity: 7, entityOwner: 0, x: 3, z: 4 };
const isEnemy = (o: number) => o !== 0;

describe("resolveSmartOrder", () => {
  it("ground → move, enemy → attack, ally → move, modifier → attack-move", () => {
    expect(resolveSmartOrder(ground, false, isEnemy)).toBe(SmartOrder.Move);
    expect(resolveSmartOrder(ground, true, isEnemy)).toBe(SmartOrder.AttackMove);
    expect(resolveSmartOrder(enemy, false, isEnemy)).toBe(SmartOrder.Attack);
    expect(resolveSmartOrder(enemy, true, isEnemy)).toBe(SmartOrder.Attack);
    expect(resolveSmartOrder(friend, false, isEnemy)).toBe(SmartOrder.Move);
    expect(resolveSmartOrder(friend, true, isEnemy)).toBe(SmartOrder.AttackMove);
  });
});

describe("buildOrderCommands", () => {
  it("move uses Q16.16 metres", () => {
    const [c] = buildOrderCommands(SmartOrder.Move, 0, [1, 2], ground);
    expect(c).toEqual({ kind: CommandKind.Move, player: 0, flags: 0, units: [1, 2], x: 10.5 * 65536, y: 20 * 65536 });
  });
  it("attack-move sets FLAG_ATTACK_MOVE", () => {
    const [c] = buildOrderCommands(SmartOrder.AttackMove, 1, [1], ground);
    expect(c.kind === CommandKind.Move && c.flags).toBe(FLAG_ATTACK_MOVE);
  });
  it("attack targets the entity; non-attackers move onto it", () => {
    const cmds = buildOrderCommands(SmartOrder.Attack, 0, [1, 2, 3], enemy, (id) => id !== 2);
    expect(cmds).toEqual([
      { kind: CommandKind.Attack, player: 0, flags: 0, units: [1, 3], target: 42 },
      { kind: CommandKind.Move, player: 0, flags: 0, units: [2], x: 30 * 65536, y: 40 * 65536 },
    ]);
  });
  it("splits large selections to fit the wire format and encodes", () => {
    const units = Array.from({ length: 600 }, (_, i) => i);
    const cmds = buildOrderCommands(SmartOrder.Move, 0, units, ground);
    expect(cmds).toHaveLength(Math.ceil(600 / UNITS_PER_ORDER));
    expect(cmds.flatMap((c) => (c.kind === CommandKind.Move ? c.units : []))).toEqual(units);
    for (const c of cmds) expect(decodeCommand(encodeCommand(c))).toEqual(c);
    const stops = buildStopCommands(0, units);
    expect(stops).toHaveLength(3);
    for (const c of stops) expect(decodeCommand(encodeCommand(c))).toEqual(c);
    const attacks = buildOrderCommands(SmartOrder.Attack, 0, units, enemy);
    for (const c of attacks) expect(decodeCommand(encodeCommand(c))).toEqual(c);
  });
  it("nothing selected → no commands", () => {
    expect(buildOrderCommands(SmartOrder.Move, 0, [], ground)).toEqual([]);
    expect(buildOrderCommands(SmartOrder.None, 0, [1], ground)).toEqual([]);
  });
  it("toQ16 clamps", () => {
    expect(toQ16(-3)).toBe(0);
    expect(toQ16(Number.NaN)).toBe(0);
    expect(toQ16(1)).toBe(65536);
  });
});

describe("SelectionOverlay 3D ground order markers", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubElement = () => ({
    style: {} as Record<string, string>,
    addEventListener: () => {},
    appendChild: () => {},
    remove: () => {},
    setPointerCapture: () => {},
  });

  it("renders distinct geometries and animation curves for Move, AttackMove, and Attack, and pools cleanly", () => {
    vi.stubGlobal("document", { createElement: stubElement, body: stubElement() });
    const scene = new Scene();
    let groundHeight = 3.5;
    const overlay = new SelectionOverlay(scene, undefined, () => groundHeight);
    const baseChildren = scene.children.length;

    overlay.marker(12, 0, 24, SmartOrder.Move);
    overlay.marker(16, 0, 28, SmartOrder.AttackMove);
    overlay.marker(20, 0, 32, SmartOrder.Attack);

    expect(overlay.activeMarkerCount).toBe(3);
    expect(scene.children.length).toBe(baseChildren + 3);

    const moveGroup = scene.children[baseChildren];
    const attackMoveGroup = scene.children[baseChildren + 1];
    const attackGroup = scene.children[baseChildren + 2];
    expect(moveGroup?.name).toBe("order-marker:move");
    expect(attackMoveGroup?.name).toBe("order-marker:attack-move");
    expect(attackGroup?.name).toBe("order-marker:attack");
    expect(moveGroup?.position.y).toBeCloseTo(3.7, 3);

    // Distinct glyph geometries across all 3 order types.
    const moveGlyph = (moveGroup?.children[1] as { geometry?: unknown } | undefined)?.geometry;
    const amGlyph = (attackMoveGroup?.children[1] as { geometry?: unknown } | undefined)?.geometry;
    const atkGlyph = (attackGroup?.children[1] as { geometry?: unknown } | undefined)?.geometry;
    expect(moveGlyph).toBeDefined();
    expect(moveGlyph).not.toBe(amGlyph);
    expect(amGlyph).not.toBe(atkGlyph);
    expect(moveGlyph).not.toBe(atkGlyph);

    // Colors match emerald Move, amber AttackMove, crimson Attack.
    expect(MARKER_COLORS[SmartOrder.Move]).toBe(0x7dff9a);
    expect(MARKER_COLORS[SmartOrder.AttackMove]).toBe(0xffb020);
    expect(MARKER_COLORS[SmartOrder.Attack]).toBe(0xff3b30);

    // Terrain height updates track live terrain changes; expiration recycles into pool.
    groundHeight = 6.0;
    overlay.update(MARKER_LIFE_S * 0.5);
    expect(moveGroup?.position.y).toBeCloseTo(6.2, 3);

    overlay.update(MARKER_LIFE_S);
    expect(overlay.activeMarkerCount).toBe(0);
    expect(overlay.pooledMarkerCount).toBe(3);
    expect(scene.children.length).toBe(baseChildren);

    // Subsequent marker reuses pooled instance instead of allocating a new one.
    overlay.marker(10, 0, 10, SmartOrder.AttackMove);
    expect(overlay.activeMarkerCount).toBe(1);
    expect(overlay.pooledMarkerCount).toBe(2);

    overlay.dispose();
    expect(scene.children.length).toBe(0);
  });

  it("respects reducedMotion by keeping steady marker scale without rotation", () => {
    const moveAnim0 = markerFrameState(SmartOrder.Move, 0.1, false);
    const moveAnim1 = markerFrameState(SmartOrder.Move, 0.8, false);
    expect(moveAnim1.ringScale).toBeGreaterThan(moveAnim0.ringScale);
    expect(moveAnim1.glyphScale).toBeLessThan(moveAnim0.glyphScale);

    const attackAnim = markerFrameState(SmartOrder.Attack, 0.1, false);
    expect(attackAnim.glyphRotationY).toBeGreaterThan(0);

    for (const order of [SmartOrder.Move, SmartOrder.AttackMove, SmartOrder.Attack]) {
      const rm0 = markerFrameState(order, 0.1, true);
      const rm1 = markerFrameState(order, 0.8, true);
      expect(rm0.ringScale).toBe(rm1.ringScale);
      expect(rm0.glyphScale).toBe(rm1.glyphScale);
      expect(rm0.glyphRotationY).toBe(0);
      expect(rm1.glyphOpacity).toBeLessThan(rm0.glyphOpacity);
    }
  });
});

describe("InputController classic A + Left-Click Attack-Move", () => {
  afterEach(() => vi.unstubAllGlobals());

  function createHarness(opts?: { powerActive?: () => boolean }) {
    const canvasListeners = new Map<string, (e: unknown) => void>();
    const windowListeners = new Map<string, (e: unknown) => void>();
    const makeEl = () => ({
      id: "",
      textContent: "",
      style: { cursor: "", display: "" } as Record<string, string>,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        canvasListeners.set(type, fn);
      },
      appendChild: () => {},
      remove: () => {},
      setPointerCapture: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
      clientWidth: 200,
      clientHeight: 200,
    });
    const canvas = makeEl();
    const body = makeEl();
    vi.stubGlobal("document", { createElement: makeEl, body });
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        windowListeners.set(type, fn);
      },
    });
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("HTMLSelectElement", class {});

    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(20, 40, 45);
    camera.lookAt(20, 0, 20);
    camera.updateMatrixWorld();

    const snap = makeSnapshot(1, [
      { id: 1, type: EntityType.Unit, owner: 0, x: 18, z: 20, hp: 240, maxHp: 240 },
      { id: 2, type: EntityType.Hub, owner: 0, x: 8, z: 8, hp: 4000, maxHp: 4000 },
      { id: 9, type: EntityType.Unit, owner: 1, x: 20, z: 20, hp: 240, maxHp: 240 },
    ]);
    const send = vi.fn();
    const onOrder = vi.fn();
    const centerOn = vi.fn();

    const input = new InputController({
      canvas: canvas as unknown as HTMLCanvasElement,
      camera,
      rts: { distance: 95, centerOn } as unknown as InputDeps["rts"],
      sim: {
        cur: snap,
        prev: snap,
        curTime: 0,
        heights: new Uint8Array(64 * 64),
        fog: { version: 0, filter: (from: Int32Array) => from },
        send,
      } as unknown as InputDeps["sim"],
      info: { width: 64, height: 64 } as InputDeps["info"],
      localPlayer: 0,
      scene,
      isPowerActive: opts?.powerActive,
      onOrder,
    });

    const fireKey = (code: string, extra: Record<string, unknown> = {}) => {
      windowListeners.get("keydown")?.({
        code,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {},
        ...extra,
      });
    };
    const firePointer = (type: "pointerdown" | "pointermove" | "pointerup", e: Record<string, unknown>) => {
      canvasListeners.get(type)?.({
        pointerId: 1,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        ...e,
      });
    };

    return { input, canvas, send, onOrder, centerOn, fireKey, firePointer };
  }

  it("does not arm on A when selection is empty or contains only non-mobile structures", () => {
    const { input, canvas, fireKey } = createHarness();
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(false);
    expect(canvas.style.cursor).toBe("");

    // Selecting only the Hub cannot arm Attack-Move either.
    input.selection.set([2]);
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(false);
  });

  it("arms on A with units selected, sets crosshair + prompt, and dispatches AttackMove on Left-Click without box-selecting", () => {
    const { input, canvas, send, onOrder, fireKey, firePointer } = createHarness();
    input.selection.set([1]);

    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    expect(input.attackMovePrompt).toBe(ATTACK_MOVE_PROMPT);
    expect(input.promptElement?.style.display).toBe("block");
    expect(canvas.style.cursor).toBe("crosshair");

    // Left-click empty ground (top-left away from enemy unit at centre) -> AttackMove, disarmed, selection preserved!
    firePointer("pointerdown", { button: 0, clientX: 30, clientY: 30 });
    expect(input.attackMoveArmed).toBe(false);
    expect(input.attackMovePrompt).toBeNull();
    expect(input.promptElement?.style.display).toBe("none");
    expect(canvas.style.cursor).toBe("");
    expect(onOrder).toHaveBeenCalledWith(SmartOrder.AttackMove);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]?.[0];
    expect(sent?.[0]).toMatchObject({
      kind: CommandKind.Move,
      player: 0,
      units: [1],
      flags: FLAG_ATTACK_MOVE,
    });

    // Moving and releasing the pointer after the A-Move click must NOT drag-box or deselect unit 1.
    firePointer("pointermove", { button: 0, clientX: 90, clientY: 90 });
    firePointer("pointerup", { button: 0, clientX: 90, clientY: 90 });
    expect(input.selection.ids).toEqual([1]);

    // Re-arm and left-click directly on enemy unit 9 (projected at screen centre 100, 100) -> Attack order!
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    firePointer("pointerdown", { button: 0, clientX: 100, clientY: 100 });
    expect(input.attackMoveArmed).toBe(false);
    expect(onOrder).toHaveBeenLastCalledWith(SmartOrder.Attack);
    expect(send.mock.calls[1]?.[0]?.[0]).toMatchObject({
      kind: CommandKind.Attack,
      player: 0,
      units: [1],
      target: 9,
    });
  });

  it("disarms cleanly on Escape, Right-Click, power arming, terraform brush, or clearing selection", () => {
    let powerArmed = false;
    const { input, canvas, send, fireKey, firePointer } = createHarness({
      powerActive: () => powerArmed,
    });
    input.selection.set([1]);

    // 1. Escape disarms without clearing the selection.
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    fireKey("Escape");
    expect(input.attackMoveArmed).toBe(false);
    expect(canvas.style.cursor).toBe("");
    expect(input.selection.ids).toEqual([1]);

    // 2. Plain Right-Click cancels Attack-Move without issuing a Move order.
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    firePointer("pointerdown", { button: 2, clientX: 40, clientY: 40 });
    expect(input.attackMoveArmed).toBe(false);
    expect(canvas.style.cursor).toBe("");
    expect(send).not.toHaveBeenCalled();

    // 3. Enabling a terraform brush disarms Attack-Move (via hotkey or setter).
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    fireKey("KeyR");
    expect(input.terraformMode).toBe("raise");
    expect(input.attackMoveArmed).toBe(false);
    input.terraformMode = "off";

    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    input.terraformMode = "lower";
    expect(input.attackMoveArmed).toBe(false);
    input.terraformMode = "off";

    // 4. Arming a leader power disarms Attack-Move and blocks re-arming while active.
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    powerArmed = true;
    input.update(0);
    expect(input.attackMoveArmed).toBe(false);
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(false);
    powerArmed = false;

    // 5. Clearing selection disarms Attack-Move immediately.
    fireKey("KeyF");
    expect(input.attackMoveArmed).toBe(true);
    input.selection.clear();
    expect(input.attackMoveArmed).toBe(false);
    expect(canvas.style.cursor).toBe("");

    // 6. Existing Ctrl + Right-Click and direct orderAt(..., true) continue to work identically.
    input.selection.set([1]);
    firePointer("pointerdown", { button: 2, clientX: 40, clientY: 40, ctrlKey: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]?.[0]).toMatchObject({
      kind: CommandKind.Move,
      flags: FLAG_ATTACK_MOVE,
    });
    expect(input.orderAt(45, 45, true)).toBe(SmartOrder.AttackMove);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
