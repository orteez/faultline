import { EntityType } from "@faultline/sim";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InputController, type InputDeps } from "../src/input/controller.ts";
import {
  BACK_NOTICE_MS,
  type CommandGate,
  CommandNotice,
  canCommand,
  RETURNING_TEXT_MS,
} from "../src/net/command-gate.ts";
import { formatNetworkStatus } from "../src/ui/multiplayer-panel.ts";
import { makeSnapshot } from "./helpers.ts";

const OPEN: CommandGate = {
  spectator: false,
  connection: "connected",
  resuming: false,
  level: true,
  aiHeld: false,
  ended: false,
};

describe("canCommand (ADR-0036 §5)", () => {
  it("needs every condition", () => {
    expect(canCommand(OPEN)).toBe(true);
    const closed: Partial<CommandGate>[] = [
      { spectator: true },
      { connection: "reconnecting" },
      { connection: "closed" },
      { resuming: true },
      { level: false },
      { aiHeld: true },
      { ended: true },
    ];
    for (const change of closed) expect(canCommand({ ...OPEN, ...change }), JSON.stringify(change)).toBe(false);
  });
});

describe("CommandNotice", () => {
  it("says control is returning, then only that the AI commands, then once that it is back", () => {
    const notice = new CommandNotice();
    const held = { ...OPEN, aiHeld: true };
    expect(notice.update(0, OPEN)).toBeNull();
    expect(notice.update(1000, held)).toBe("returning");
    expect(notice.update(1000 + RETURNING_TEXT_MS - 1, held)).toBe("returning");
    expect(notice.update(1000 + RETURNING_TEXT_MS, held)).toBe("held");
    expect(notice.update(20_000, OPEN)).toBe("back");
    expect(notice.update(20_000 + BACK_NOTICE_MS - 1, OPEN)).toBe("back");
    expect(notice.update(20_000 + BACK_NOTICE_MS, OPEN)).toBeNull();
    expect(notice.update(60_000, OPEN)).toBeNull();
  });

  it("waits for canCommand before saying back, and says nothing after a drop without a takeover", () => {
    const notice = new CommandNotice();
    expect(notice.update(0, { ...OPEN, connection: "reconnecting" })).toBeNull();
    expect(notice.update(100, OPEN)).toBeNull();
    notice.held(); // seen while no frame was drawn
    expect(notice.update(200, { ...OPEN, level: false })).toBeNull();
    expect(notice.update(300, OPEN)).toBe("back");
  });
});

describe("the banner", () => {
  const status = (more: object) => formatNetworkStatus({ inMultiplayer: true, connectionState: "connected", ...more });

  it("shows each state", () => {
    expect(status({ connectionState: "reconnecting" }).bannerText).toBe("Reconnecting… Your orders are not being sent");
    expect(status({ connectionState: "reconnecting", spectating: true }).bannerText).toBe("Reconnecting…");
    expect(status({ syncing: true, command: "returning" }).bannerText).toBe(
      "Reconnecting… Your orders are not being sent",
    );
    expect(status({ command: "returning" }).bannerText).toBe("The AI is commanding your army. Returning control…");
    expect(status({ command: "held" }).bannerText).toBe("The AI is commanding your army");
    expect(status({ command: "back" }).bannerText).toBe("You're back in control");
    expect(status({ command: null }).bannerKind).toBe("none");
  });
});

/** An element that takes whatever the input layer does to it. */
const element = () => ({
  style: {},
  addEventListener: () => {},
  appendChild: () => {},
  setPointerCapture: () => {},
});

describe("InputController while orders are dropped", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends nothing, marks nothing and acknowledges nothing", () => {
    vi.stubGlobal("document", { createElement: element, body: element() });
    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(10, 20, 10);
    camera.lookAt(10, 0, 10);
    const snap = makeSnapshot(1, [{ id: 3, type: EntityType.Unit, owner: 0, x: 10, z: 10 }]);
    const send = vi.fn();
    const onOrder = vi.fn();
    const onTerraform = vi.fn();
    let allowed = false;
    let keydown: (e: object) => void = () => {};
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (e: object) => void) => {
        if (type === "keydown") keydown = fn;
      },
    });
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("HTMLTextAreaElement", class {});
    const input = new InputController({
      canvas: { ...element(), clientWidth: 100, clientHeight: 100 } as unknown as HTMLCanvasElement,
      camera,
      rts: { distance: 95 } as InputDeps["rts"],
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
      canCommand: () => allowed,
      onOrder,
      onTerraform,
    });
    input.selection.set([3]);
    input.update(0);
    const drawn = () => scene.children.length;
    const before = drawn();
    const stop = { code: "KeyH", preventDefault: () => {} };
    const pointer = { button: 0, clientX: 50, clientY: 50, pointerId: 1 };
    const terraform = () => (input as unknown as { onPointerDown(e: object): void }).onPointerDown(pointer);
    Object.assign((input as unknown as { d: InputDeps }).d.canvas, {
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    });

    input.orderAt(50, 50, false);
    keydown(stop);
    input.terraformMode = "raise";
    terraform();
    expect(send).not.toHaveBeenCalled();
    expect(onOrder).not.toHaveBeenCalled();
    expect(onTerraform).not.toHaveBeenCalled();
    expect(input.ordersSent).toBe(0);
    expect(drawn()).toBe(before);

    allowed = true;
    terraform();
    input.terraformMode = "off";
    input.orderAt(50, 50, false);
    keydown(stop);
    expect(send).toHaveBeenCalledTimes(3);
    expect(onOrder).toHaveBeenCalledTimes(1);
    expect(onTerraform).toHaveBeenCalledTimes(1);
    expect(drawn()).toBe(before + 1);
  });
});
