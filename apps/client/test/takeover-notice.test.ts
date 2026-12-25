import { describe, expect, it } from "vitest";
import { createPlayerLabel } from "../src/net/player-name.ts";
import { TakeoverNotice } from "../src/ui/takeover-notice.ts";

/** Four players; `held` are the slots the AI has. */
const state = (held: number[], extra: { catchingUp?: boolean; eliminated?: number } = {}) => ({
  catchingUp: extra.catchingUp,
  players: [0, 1, 2, 3].map((slot) => ({
    slot,
    aiControlled: held.includes(slot),
    eliminated: extra.eliminated === slot,
  })),
});

describe("TakeoverNotice", () => {
  it("says once that a player is back", () => {
    const notice = new TakeoverNotice(0);
    expect([[], [1], [1], [], []].map((held) => notice.update(state(held)))).toEqual([
      null,
      null,
      null,
      "Player 2 is back",
      null,
    ]);
  });

  it("uses the player's name when it has one", () => {
    const notice = new TakeoverNotice(0, createPlayerLabel(["Ada", "Grace"]));
    notice.update(state([1]));
    expect(notice.update(state([]))).toBe("Grace is back");
  });

  it("names everyone who came back together, but not us", () => {
    const notice = new TakeoverNotice(0);
    notice.update(state([0, 1, 3]));
    expect(notice.update(state([]))).toBe("Player 2 and Player 4 are back");
    const spectator = new TakeoverNotice(-1);
    spectator.update(state([0]));
    expect(spectator.update(state([]))).toBe("Player 1 is back");
  });

  it("says nothing about returns that happened while we were catching up", () => {
    const notice = new TakeoverNotice(0);
    notice.update(state([1]));
    expect(notice.update(state([1], { catchingUp: true }))).toBeNull();
    expect(notice.update(state([], { catchingUp: true }))).toBeNull();
    expect(notice.update(state([]))).toBeNull();
  });

  it("does not welcome back an eliminated player", () => {
    const notice = new TakeoverNotice(0);
    notice.update(state([1]));
    expect(notice.update(state([], { eliminated: 1 }))).toBeNull();
  });
});
