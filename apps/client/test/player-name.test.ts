import { describe, expect, it } from "vitest";
import {
  ACTIVE_MATCH_STORAGE_KEY,
  ApiClient,
  createPlayerLabel,
  loadActiveMatch,
  lobbySlotNames,
  MAX_DISPLAY_NAME_RUNES,
  queueSlotNames,
  type StorageLike,
  sanitizePlayerName,
} from "../src/net/index.ts";
import { formatNetworkStatus } from "../src/ui/multiplayer-panel.ts";

function memory(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

describe("sanitizePlayerName", () => {
  it("drops controls and bidirectional overrides, and keeps what the server keeps", () => {
    expect(sanitizePlayerName("  A\u0000d\u202Ea\u2066\n ")).toBe("Ada");
    expect(sanitizePlayerName("Zoë 🌋 <i>")).toBe("Zoë 🌋 <i>");
    expect([...sanitizePlayerName("🌋".repeat(40))]).toHaveLength(MAX_DISPLAY_NAME_RUNES);
    expect(sanitizePlayerName(7)).toBe("");
  });
});

describe("createPlayerLabel", () => {
  it("names a slot, or says Player N, or which bot it is", () => {
    const label = createPlayerLabel(["Ada", "", ""], [{}, {}, { bot: "hard" }]);
    expect([0, 1, 2, 3].map(label)).toEqual(["Ada", "Player 2", "Bot (hard)", "Player 4"]);
  });

  it("tells equal names apart by player number, and from another slot's fallback", () => {
    expect([0, 1].map(createPlayerLabel(["Ada", "ada"]))).toEqual(["Ada (1)", "ada (2)"]);
    expect([0, 1].map(createPlayerLabel(["Player 2", ""]))).toEqual(["Player 2 (1)", "Player 2"]);
  });

  it("is what the AI badge says", () => {
    const view = formatNetworkStatus({
      inMultiplayer: true,
      connectionState: "connected",
      aiTakeoverPlayers: [1],
      playerLabel: createPlayerLabel(["Ada", "Grace"]),
    });
    expect(view.takeoverBadges).toEqual(["AI commanding Grace"]);
  });
});

describe("slot names", () => {
  it("come from the launched lobby's slots, bots left to the descriptor", () => {
    expect(
      lobbySlotNames([
        { slot: 0, displayName: "Ada" },
        { slot: 1, displayName: "Bot", bot: "easy" },
      ]),
    ).toEqual(["Ada", ""]);
  });

  it("come from the quick-play reply, or as much of them as an older api gives", () => {
    expect(queueSlotNames({ slotNames: ["Ada", "Grace"] }, "Grace")).toEqual(["Ada", "Grace"]);
    expect(queueSlotNames({ slot: 1, maxPlayers: 2, opponentName: "Ada" }, "Grace")).toEqual(["Ada", "Grace"]);
    expect(queueSlotNames({ slot: 1, maxPlayers: 4, opponentName: "Ada" }, "Grace")).toEqual([]);
  });
});

describe("stored match names", () => {
  const record = {
    matchId: "m",
    relayUrl: "ws://r",
    token: "t",
    playerId: 0,
    simVersion: 1,
    contentVersion: 1,
    resumeToken: "",
  };
  const load = (names: unknown) => {
    const storage = memory();
    storage.setItem(ACTIVE_MATCH_STORAGE_KEY, JSON.stringify({ ...record, names }));
    return loadActiveMatch(storage);
  };

  it("survive a reload, cleaned", () => {
    expect(load(["Ada\u202E", ""])?.names).toEqual(["Ada", ""]);
  });

  it("are dropped, keeping the match, when they are not names", () => {
    for (const bad of ["Ada", [1], Array(9).fill("x"), ["x".repeat(MAX_DISPLAY_NAME_RUNES + 1)]]) {
      expect(load(bad)).toEqual(record);
    }
  });
});

describe("ApiClient.ensureGuest with names", () => {
  function setup() {
    const bodies: unknown[] = [];
    const storage = memory();
    const api = new ApiClient({
      storage,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        // The server cleans names too, and may cut more than we did.
        const displayName = body.displayName ? body.displayName.slice(0, 3) : "Guest-4F2A";
        return new Response(JSON.stringify({ accountId: `g${bodies.length}`, token: "t", displayName }), {
          status: 201,
        });
      },
    });
    return { api, bodies, storage };
  }

  it("keeps the guest for the same name, also when the server cut it", async () => {
    const { api, bodies } = setup();
    const first = await api.ensureGuest("Grace");
    expect((await api.ensureGuest("Grace")).accountId).toBe(first.accountId);
    expect(bodies).toEqual([{ displayName: "Grace" }]);
  });

  it("asks anew for another name, and sends nothing for an empty one", async () => {
    const { api, bodies } = setup();
    await api.ensureGuest("");
    await api.ensureGuest("");
    await api.ensureGuest("Ada");
    await api.ensureGuest();
    await api.ensureGuest("");
    expect(bodies).toEqual([{}, { displayName: "Ada" }, {}]);
  });
});
