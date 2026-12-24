import { describe, expect, it } from "vitest";
import {
  type CatchUpModel,
  CatchUpScreen,
  type CatchUpStatus,
  leaveMatchUrl,
  SHOW_DELAY_MS,
  STALL_MS,
} from "../src/ui/catch-up-screen.ts";

function setup() {
  let now = 0;
  let poll: (() => void) | null = null;
  const tracker = { active: false, progress: 0 };
  const status: CatchUpStatus = { connection: "connected", endText: null };
  let shown: CatchUpModel | null = null;
  let shows = 0;
  const screen = new CatchUpScreen({
    tracker,
    view: {
      show: (model) => {
        shown = model;
        shows++;
      },
      hide: () => {
        shown = null;
      },
    },
    status: () => ({ ...status }),
    now: () => now,
    setInterval: (fn) => {
      poll = fn;
      return 1;
    },
    clearInterval: () => {
      poll = null;
    },
  });
  return {
    screen,
    tracker,
    status,
    shown: () => shown,
    shows: () => shows,
    polling: () => poll !== null,
    start() {
      tracker.active = true;
      screen.update();
    },
    advance(ms: number) {
      for (const until = now + ms; now < until; ) {
        now += 100;
        poll?.();
      }
    },
    end() {
      tracker.active = false;
      screen.update();
    },
  };
}

describe("CatchUpScreen", () => {
  it("shows nothing for a catch-up that ends at once", () => {
    const t = setup();
    t.start();
    t.advance(SHOW_DELAY_MS - 100);
    t.end();
    t.advance(1000);
    expect(t.shows()).toBe(0);
    expect(t.polling()).toBe(false);
  });

  it("shows progress after the delay and goes away when the sim is level", () => {
    const t = setup();
    t.start();
    t.tracker.progress = 0.426;
    t.advance(SHOW_DELAY_MS);
    expect(t.shown()).toMatchObject({ title: "Catching up with the match", percent: 42, failed: false });
    t.end();
    expect(t.shown()).toBeNull();
    expect(t.polling()).toBe(false);
  });

  it("offers a way out when progress stops, and takes it back when progress returns", () => {
    const t = setup();
    t.start();
    t.advance(STALL_MS);
    expect(t.shown()).toMatchObject({ title: "Catching up has stopped", failed: true });
    t.tracker.progress = 0.1;
    t.advance(100);
    expect(t.shown()).toMatchObject({ failed: false });
  });

  it("does not wait for the timeout when the worker fails", () => {
    const t = setup();
    t.screen.fail("ignored while nothing is catching up");
    t.start();
    t.screen.fail("out of memory");
    expect(t.shown()).toMatchObject({ detail: "out of memory", failed: true });
    t.advance(1000);
    expect(t.shown()).toMatchObject({ detail: "out of memory", failed: true });
    // A new rebuild starts clean.
    t.end();
    t.start();
    t.advance(SHOW_DELAY_MS);
    expect(t.shown()).toMatchObject({ failed: false });
  });

  it("says when the socket drops, without calling the rebuild stuck while it reconnects", () => {
    const t = setup();
    t.start();
    t.status.connection = "reconnecting";
    t.advance(STALL_MS * 2);
    expect(t.shown()).toMatchObject({ title: "Connection lost", detail: "Reconnecting to the match…", failed: false });
    t.status.connection = "closed";
    t.advance(100);
    expect(t.shown()).toMatchObject({ title: "Connection lost", failed: true });
  });

  it("keeps going when the match ends during a rebuild, and says why if it cannot finish", () => {
    const t = setup();
    t.start();
    t.status.endText = "Match ended — abandoned.";
    t.advance(SHOW_DELAY_MS);
    expect(t.shown()).toMatchObject({ title: "Catching up with the match", failed: false });
    t.advance(STALL_MS);
    expect(t.shown()).toMatchObject({ detail: "Match ended — abandoned.", failed: true });
  });

  it("leaves to the same game without the match", () => {
    expect(
      leaveMatchUrl("https://x.test/g/?match=m1&relay=ws%3A%2F%2Fr&spectate=1&api=http%3A%2F%2Fa&leader=rook"),
    ).toBe("https://x.test/g/?api=http%3A%2F%2Fa&leader=rook");
  });
});
