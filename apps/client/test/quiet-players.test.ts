import { describe, expect, it } from "vitest";
import { createPlayerLabel } from "../src/net/player-name.ts";
import { QuietPlayers } from "../src/net/quiet-players.ts";
import { formatNetworkStatus } from "../src/ui/multiplayer-panel.ts";

const player = (slot: number, over: { aiControlled?: boolean; eliminated?: boolean } = {}) => ({
  slot,
  aiControlled: false,
  eliminated: false,
  ...over,
});

function quiet() {
  let now = 10_000;
  return {
    players: new QuietPlayers(() => now),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const badges = (quietPlayers: { slot: number; takeoverInMs: number }[], aiTakeoverPlayers: number[] = []) =>
  formatNetworkStatus({
    inMultiplayer: true,
    connectionState: "connected",
    quietPlayers,
    aiTakeoverPlayers,
    playerLabel: createPlayerLabel(["Robin", "Alex"]),
  }).takeoverBadges;

describe("QuietPlayers (ADR-0038 §3)", () => {
  it("shows a slot until its last notice is 2 s old", () => {
    const t = quiet();
    t.players.notice({ slot: 1, takeoverInMs: 7000 });
    t.advance(1999);
    expect(t.players.shown([player(1)], 0)).toEqual([{ slot: 1, takeoverInMs: 7000 }]);
    t.players.notice({ slot: 1, takeoverInMs: 5000 });
    t.advance(1999);
    expect(t.players.shown([player(1)], 0)).toEqual([{ slot: 1, takeoverInMs: 5000 }]);
    t.advance(1);
    expect(t.players.shown([player(1)], 0)).toEqual([]);
  });

  it("hides a slot while the sim shows the AI holding it, and shows it when the human is back in time", () => {
    const t = quiet();
    // A client that has just resumed: its sim is still where the AI held the slot.
    t.players.notice({ slot: 1, takeoverInMs: 6000 });
    expect(t.players.shown([player(1, { aiControlled: true })], 0)).toEqual([]);
    t.advance(1500);
    expect(t.players.shown([player(1)], 0)).toEqual([{ slot: 1, takeoverInMs: 6000 }]);
  });

  it("never shows our own slot or an eliminated player", () => {
    const t = quiet();
    t.players.notice({ slot: 0, takeoverInMs: 6000 });
    t.players.notice({ slot: 1, takeoverInMs: 6000 });
    expect(t.players.shown([player(0), player(1, { eliminated: true })], 0)).toEqual([]);
  });

  it("shows two silent players in slot order, and works before the first match state", () => {
    const t = quiet();
    t.players.notice({ slot: 3, takeoverInMs: 4000 });
    t.players.notice({ slot: 1, takeoverInMs: 6000 });
    expect(t.players.shown(undefined, -1).map((p) => p.slot)).toEqual([1, 3]);
  });
});

describe("the line of a silent player", () => {
  it("rounds the time up to whole seconds, and says so at 0", () => {
    const line = (takeoverInMs: number) => badges([{ slot: 1, takeoverInMs }]);
    expect(line(7000)).toEqual(["Alex lost connection — AI takes over in 7 s"]);
    expect(line(6980)).toEqual(["Alex lost connection — AI takes over in 7 s"]);
    expect(line(0)).toEqual(["Alex lost connection — AI is taking over"]);
  });

  it("is a badge per slot beside the AI badges, not a banner", () => {
    const quietOnes = [
      { slot: 0, takeoverInMs: 3000 },
      { slot: 2, takeoverInMs: 1 },
    ];
    expect(badges(quietOnes, [1])).toEqual([
      "Robin lost connection — AI takes over in 3 s",
      "AI commanding Alex",
      "Player 3 lost connection — AI takes over in 1 s",
    ]);
    const view = formatNetworkStatus({ inMultiplayer: true, connectionState: "connected", quietPlayers: quietOnes });
    expect(view.bannerKind).toBe("none");
  });
});
