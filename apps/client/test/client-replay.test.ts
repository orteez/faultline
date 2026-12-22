import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatTickTime,
  parseTimeParam,
  ReplayBar,
  type ReplaySpeed,
  SPEED_OPTIONS,
} from "../src/replay/client-replay.ts";

describe("parseTimeParam and formatTickTime", () => {
  it("parses duration strings and raw ticks case-insensitively", () => {
    expect(parseTimeParam("8m30s")).toBe(10200);
    expect(parseTimeParam("8M30S")).toBe(10200);
    expect(parseTimeParam("2m")).toBe(2400);
    expect(parseTimeParam("2M")).toBe(2400);
    expect(parseTimeParam("90s")).toBe(1800);
    expect(parseTimeParam("90S")).toBe(1800);
    expect(parseTimeParam("1200")).toBe(1200);
    expect(parseTimeParam("0")).toBe(0);
    expect(parseTimeParam("0s")).toBe(0);
    expect(parseTimeParam("  1m5s  ")).toBe(1300);
    expect(parseTimeParam("10s", 10)).toBe(100);
    expect(parseTimeParam("1200", 10)).toBe(1200);
  });

  it("returns null for empty, negative, malformed, or invalid values", () => {
    expect(parseTimeParam("")).toBeNull();
    expect(parseTimeParam("   ")).toBeNull();
    expect(parseTimeParam(null)).toBeNull();
    expect(parseTimeParam(undefined)).toBeNull();
    expect(parseTimeParam("-10")).toBeNull();
    expect(parseTimeParam("-2m")).toBeNull();
    expect(parseTimeParam("12.5")).toBeNull();
    expect(parseTimeParam("NaN")).toBeNull();
    expect(parseTimeParam("Infinity")).toBeNull();
    expect(parseTimeParam("abc")).toBeNull();
    expect(parseTimeParam("10s5m")).toBeNull();
    expect(parseTimeParam("1h2m")).toBeNull();
    expect(parseTimeParam("1m2")).toBeNull();
    expect(parseTimeParam("m")).toBeNull();
    expect(parseTimeParam("s")).toBeNull();
    expect(parseTimeParam("10s", 0)).toBeNull();
    expect(parseTimeParam("10s", Number.NaN)).toBeNull();
  });

  it("formats ticks as MM:SS", () => {
    expect(formatTickTime(0)).toBe("00:00");
    expect(formatTickTime(19)).toBe("00:00");
    expect(formatTickTime(20)).toBe("00:01");
    expect(formatTickTime(1800)).toBe("01:30");
    expect(formatTickTime(10200)).toBe("08:30");
    expect(formatTickTime(-100)).toBe("00:00");
    expect(formatTickTime(Number.NaN)).toBe("00:00");
    expect(formatTickTime(120, 10)).toBe("00:12");
  });

  it("exports SPEED_OPTIONS including 0.5x", () => {
    const speeds: readonly ReplaySpeed[] = SPEED_OPTIONS;
    expect(speeds).toEqual([0.5, 1, 2, 4]);
  });
});

interface FakeElement {
  tagName: string;
  id: string;
  type: string;
  min: string;
  max: string;
  step: string;
  value: string;
  textContent: string;
  style: Record<string, string>;
  attributes: Record<string, string>;
  children: FakeElement[];
  listeners: Map<string, Array<() => void>>;
  appendChild: (child: FakeElement) => FakeElement;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (event: string, fn: () => void) => void;
  removeEventListener: (event: string, fn: () => void) => void;
  dispatch: (event: string) => void;
  remove: () => void;
}

function createFakeDom() {
  const docListeners = new Map<string, Array<() => void>>();
  const makeEl = (tag: string): FakeElement => {
    const el: FakeElement = {
      tagName: tag.toUpperCase(),
      id: "",
      type: "",
      min: "",
      max: "",
      step: "",
      value: "",
      textContent: "",
      style: {},
      attributes: {},
      children: [],
      listeners: new Map(),
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(k, v) {
        this.attributes[k] = v;
      },
      addEventListener(event, fn) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
      },
      removeEventListener(event, fn) {
        const list = this.listeners.get(event) ?? [];
        this.listeners.set(
          event,
          list.filter((f) => f !== fn),
        );
      },
      dispatch(event) {
        for (const fn of this.listeners.get(event) ?? []) {
          fn();
        }
      },
      remove() {
        const idx = body.children.indexOf(this);
        if (idx >= 0) body.children.splice(idx, 1);
      },
    };
    return el;
  };
  const body = makeEl("body");
  const document = {
    body,
    createElement: (tag: string) => makeEl(tag),
    addEventListener: (event: string, fn: () => void) => {
      const list = docListeners.get(event) ?? [];
      list.push(fn);
      docListeners.set(event, list);
    },
    removeEventListener: (event: string, fn: () => void) => {
      const list = docListeners.get(event) ?? [];
      docListeners.set(
        event,
        list.filter((f) => f !== fn),
      );
    },
  };
  return { document, body };
}

function findAll(root: FakeElement, pred: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  if (pred(root)) out.push(root);
  for (const child of root.children) {
    out.push(...findAll(child, pred));
  }
  return out;
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

describe("ReplayBar", () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  it("constructs, updates, and disposes safely in Node without document", () => {
    const bar = new ReplayBar({
      totalTicks: 1200,
      onTogglePlay: () => {},
      onSpeedChange: () => {},
      onExit: () => {},
      onSeek: () => {},
      onShareReplay: async () => "https://example.test/?t=10s",
    });
    bar.update(400);
    bar.dispose();
  });

  it("renders seek slider, skips overwrite while dragging, emits onSeek on change, and formats tick label", async () => {
    vi.useFakeTimers();
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });

    const onSeek = vi.fn();
    const onSpeedChange = vi.fn();
    const onShareReplay = vi.fn(async () => "https://example.test/?replay=1&t=01:00");

    const bar = new ReplayBar({
      totalTicks: 2400,
      onTogglePlay: () => {},
      onSpeedChange,
      onExit: () => {},
      onSeek,
      onShareReplay,
    });

    const root = must(body.children[0], "replay bar root");
    expect(findAll(root, (el) => el.textContent === "REPLAY")).toHaveLength(1);
    const slider = must(findAll(root, (el) => el.tagName === "INPUT" && el.type === "range")[0], "seek slider");
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("2400");

    // Normal update writes slider value and formatted MM:SS tick label.
    bar.update(1800);
    expect(slider.value).toBe("1800");
    expect(findAll(root, (el) => el.textContent.includes("01:30 / 02:00 (1800/2400)"))).toHaveLength(1);

    // While dragging, auto-update does not overwrite slider value.
    slider.dispatch("pointerdown");
    slider.value = "600";
    slider.dispatch("input");
    bar.update(2000);
    expect(slider.value).toBe("600");

    // Releasing/changing emits onSeek with chosen tick.
    slider.dispatch("change");
    expect(onSeek).toHaveBeenCalledWith(600);
    bar.update(700);
    expect(slider.value).toBe("700");

    // Speed buttons include 0.5×.
    const halfSpeedBtn = must(
      findAll(root, (el) => el.tagName === "BUTTON" && el.textContent === "0.5×")[0],
      "0.5× speed button",
    );
    halfSpeedBtn.dispatch("click");
    expect(onSpeedChange).toHaveBeenCalledWith(0.5);

    // Share Link button shows "Copied!" briefly after resolving non-null.
    const shareBtn = must(
      findAll(root, (el) => el.tagName === "BUTTON" && el.textContent === "Share Link")[0],
      "Share Link button",
    );
    shareBtn.dispatch("click");
    await Promise.resolve();
    await Promise.resolve();
    expect(onShareReplay).toHaveBeenCalledOnce();
    expect(shareBtn.textContent).toBe("Copied!");
    vi.advanceTimersByTime(2000);
    expect(shareBtn.textContent).toBe("Share Link");

    bar.dispose();
    expect(body.children).toHaveLength(0);
  });

  it("renders SPECTATOR badge and hides speed/play/seek/share controls when isSpectator is true", () => {
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });

    const bar = new ReplayBar({
      totalTicks: 2400,
      isSpectator: true,
      onTogglePlay: () => {},
      onSpeedChange: () => {},
      onExit: () => {},
      onSeek: () => {},
      onShareReplay: async () => "https://example.test",
    });

    const root = must(body.children[0], "spectator bar root");
    expect(findAll(root, (el) => el.textContent === "SPECTATOR")).toHaveLength(1);
    expect(findAll(root, (el) => el.textContent === "REPLAY")).toHaveLength(0);
    expect(findAll(root, (el) => el.tagName === "INPUT" && el.type === "range")).toHaveLength(0);
    expect(
      findAll(root, (el) => el.tagName === "BUTTON" && (el.textContent === "Pause" || el.textContent === "Play")),
    ).toHaveLength(0);
    expect(findAll(root, (el) => el.tagName === "BUTTON" && el.textContent.endsWith("×"))).toHaveLength(0);
    expect(findAll(root, (el) => el.tagName === "BUTTON" && el.textContent === "Share Link")).toHaveLength(0);

    bar.update(1200);
    expect(findAll(root, (el) => el.textContent.includes("01:00"))).toHaveLength(1);
    bar.dispose();
  });

  it("shows 'Shared' for void onShareReplay and leaves label unchanged for null", async () => {
    vi.useFakeTimers();
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });

    const barVoid = new ReplayBar({
      totalTicks: 100,
      onTogglePlay: () => {},
      onSpeedChange: () => {},
      onExit: () => {},
      onShareReplay: () => {},
    });
    const voidRoot = must(body.children[0], "void replay bar");
    const voidBtn = must(
      findAll(voidRoot, (el) => el.tagName === "BUTTON" && el.textContent === "Share Link")[0],
      "Share Link button (void)",
    );
    voidBtn.dispatch("click");
    await Promise.resolve();
    await Promise.resolve();
    expect(voidBtn.textContent).toBe("Shared");
    barVoid.dispose();

    const barNull = new ReplayBar({
      totalTicks: 100,
      onTogglePlay: () => {},
      onSpeedChange: () => {},
      onExit: () => {},
      onShareReplay: async () => null,
    });
    const nullRoot = must(body.children[0], "null replay bar");
    const nullBtn = must(
      findAll(nullRoot, (el) => el.tagName === "BUTTON" && el.textContent === "Share Link")[0],
      "Share Link button (null)",
    );
    nullBtn.dispatch("click");
    await Promise.resolve();
    await Promise.resolve();
    expect(nullBtn.textContent).toBe("Share Link");
    barNull.dispose();
  });
});
