import { describe, expect, it } from "vitest";
import { CatchUpTracker } from "../src/catch-up.ts";

function rebuilding(target: number) {
  const t = new CatchUpTracker();
  t.begin(target);
  t.restored(0);
  return t;
}

describe("CatchUpTracker", () => {
  it("ignores what arrives between a rebuild and its restored sim", () => {
    const t = new CatchUpTracker();
    t.begin(1000);
    // Still in flight from the replaced sim, and the replacement's own tick-0 state.
    t.historyEnd(1000);
    t.snapshot(1000);
    t.caughtUp();
    expect(t.active).toBe(true);
    expect(t.progress).toBe(0);
  });

  it("outlasts caughtUp while history mode still has turns to run", () => {
    const t = rebuilding(1000);
    t.history(1000, 80);
    t.caughtUp();
    expect(t.active).toBe(true);
    t.snapshot(1080);
    t.historyEnd(1080);
    expect(t.active).toBe(false);
  });

  it("stays on when history mode ends short of the target, until it is reached", () => {
    const t = rebuilding(1000);
    t.history(900, 0);
    t.historyEnd(900);
    expect(t.active).toBe(true);
    t.snapshot(1000);
    t.caughtUp();
    expect(t.active).toBe(false);
  });

  it("waits for the frame of the last tick before uncovering the world", () => {
    const t = rebuilding(1000);
    t.history(500, 0);
    t.snapshot(500);
    // The worker had no buffer for the last frame: it follows once one is released.
    t.history(1000, 0);
    t.historyEnd(1000);
    expect(t.active).toBe(true);
    t.snapshot(1000);
    expect(t.active).toBe(false);
  });

  it("measures a tab's backlog from where it started", () => {
    const t = new CatchUpTracker();
    t.history(2000, 400);
    expect([t.active, t.progress]).toEqual([true, 0]);
    t.history(2100, 300);
    expect(t.progress).toBe(0.25);
    t.history(2090, 0);
    expect(t.progress).toBe(0.25);
    // The backlog estimate is from the previous frame, so the end may come short of it.
    t.snapshot(2350);
    t.historyEnd(2350);
    expect(t.active).toBe(false);
  });
});
