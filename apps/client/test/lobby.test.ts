import { describe, expect, it } from "vitest";
import {
  ApiClient,
  ApiError,
  apiErrorMessage,
  type Grant,
  type Lobby,
  LobbyController,
  MAX_REPLAY_UPLOAD_BYTES,
} from "../src/net/index.ts";
import { formatLobby } from "../src/ui/multiplayer-panel.ts";

const slot = (n: number, over: Partial<Lobby["slots"][number]> = {}): Lobby["slots"][number] => ({
  slot: n,
  team: n % 2,
  occupied: true,
  displayName: `P${n}`,
  leader: "terra",
  ready: false,
  host: n === 0,
  ...over,
});

const open = (over: Partial<Lobby> = {}): Lobby => ({
  matchId: "m1",
  joinCode: "ABCD",
  mapId: "sunlit-canyon",
  mode: "1v1",
  disasters: "off",
  maxPlayers: 2,
  playerCount: 1,
  status: "open",
  slots: [slot(0), { slot: 1, team: 1, occupied: false, ready: false, host: false }],
  yourSlot: 0,
  ...over,
});

const launched = open({
  status: "launched",
  relayUrl: "ws://relay/ws",
  ticket: "tk",
  expiresAt: 1,
  descriptor: {} as Grant["descriptor"],
});

type Reply = Lobby | ApiError;

function setup(script: Partial<Record<"create" | "join" | "get" | "ready" | "launch", Reply[]>>) {
  const calls: string[] = [];
  const lobbies: Lobby[] = [];
  const grants: string[] = [];
  const errors: [string, boolean][] = [];
  let due: { fn: () => void; ms: number } | null = null;
  const next = (name: keyof typeof script) => {
    calls.push(name);
    const reply = script[name]?.shift();
    if (!reply) return Promise.reject(new Error(`unscripted ${name}`));
    return reply instanceof ApiError ? Promise.reject(reply) : Promise.resolve(reply);
  };
  const lobby = new LobbyController({
    api: {
      ensureGuest: async () => ({ accountId: "a", token: "t" }),
      createMatch: () => next("create"),
      joinMatch: () => next("join"),
      getMatch: () => next("get"),
      pickSlot: () => next("ready"),
      setBot: () => next("ready"),
      setReady: () => next("ready"),
      launchMatch: () => next("launch"),
      leaveLobby: async (code) => {
        calls.push(`leave ${code}`);
        return open();
      },
    },
    timer: (fn, ms) => {
      due = { fn, ms };
      return () => {
        due = null;
      };
    },
    onLobby: (l) => lobbies.push(l),
    onGrant: (_l, grant) => grants.push(grant.ticket),
    onError: (message, closed) => errors.push([message, closed]),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    lobby,
    calls,
    lobbies,
    grants,
    errors,
    settle,
    idle: () => due === null,
    async tick() {
      const timer = due;
      due = null;
      timer?.fn();
      await settle();
      return timer?.ms;
    },
  };
}

const versions = { simVersion: 1, contentVersion: 1 };

describe("LobbyController", () => {
  it("polls until the launch carries a grant, then stops", async () => {
    const t = setup({ create: [open()], ready: [open()], get: [open(), launched] });
    await t.lobby.create(versions);
    await t.lobby.ready(true);
    expect(await t.tick()).toBe(1500);
    await t.tick();
    expect(t.grants).toEqual(["tk"]);
    expect(t.idle()).toBe(true);
  });

  it("closes on 404 and explains the expired code", async () => {
    const t = setup({ join: [open()], get: [new ApiError(404, '{"error":"match_not_found"}')] });
    await t.lobby.join("ABCD", versions);
    await t.tick();
    expect(t.errors[0]?.[0]).toContain("expired");
    expect(t.errors[0]?.[1]).toBe(true);
    expect(t.lobby.joinCode).toBeNull();
  });

  it("backs off while busy and keeps the lobby after a refused action", async () => {
    const t = setup({
      create: [open()],
      launch: [new ApiError(409, '{"error":"not_ready"}')],
      get: [new ApiError(503, '{"error":"lobbies_full"}', 9), open()],
    });
    await t.lobby.create(versions);
    await t.lobby.launch();
    expect(t.errors.at(-1)).toEqual(["Every slot must be filled and ready before launch.", false]);
    await t.tick();
    expect(await t.tick()).toBe(9000);
    expect(t.lobby.joinCode).toBe("ABCD");
  });

  it("drops a poll that was sent before an action", async () => {
    const stale = open({ playerCount: 1 });
    const fresh = open({ playerCount: 2 });
    const t = setup({ create: [open()], get: [stale], ready: [fresh] });
    await t.lobby.create(versions);
    const polled = t.tick();
    const acted = t.lobby.ready(true);
    await Promise.all([polled, acted]);
    expect(t.lobbies.at(-1)).toBe(fresh);
  });

  it("gives up the slot on leave", async () => {
    const t = setup({ create: [open()] });
    await t.lobby.create(versions);
    t.lobby.leave();
    expect(t.calls).toContain("leave ABCD");
    expect(t.idle()).toBe(true);
  });
});

describe("formatLobby", () => {
  it("offers empty slots and launches only for a host with everyone ready", () => {
    const waiting = formatLobby(open());
    expect(waiting.canLaunch).toBe(false);
    expect(waiting.rows.map((r) => r.canMove)).toEqual([false, true]);

    const ready = open({ playerCount: 2, slots: [slot(0, { ready: true }), slot(1, { ready: true })] });
    expect(formatLobby(ready).canLaunch).toBe(true);
    expect(formatLobby({ ...ready, yourSlot: 1 }).canLaunch).toBe(false);
  });
});

describe("ApiClient", () => {
  const memory = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
  };

  it("sends lobby actions with the guest bearer and renews a refused token once", async () => {
    const seen: string[] = [];
    let guests = 0;
    const api = new ApiClient({
      baseUrl: "http://api",
      storage: memory(),
      fetchImpl: async (url, init) => {
        const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
        seen.push(`${url.slice("http://api".length)} ${auth} ${String(init?.body ?? "")}`.trim());
        if (url.endsWith("/v1/guests")) return Response.json({ accountId: "a", token: `t${++guests}` });
        if (auth === "Bearer t1") return Response.json({ error: "invalid_token" }, { status: 401 });
        return Response.json(open());
      },
    });
    await api.ensureGuest();
    await api.setReady("ABCD", false);
    expect(seen.at(-1)).toBe('/v1/matches/ABCD/ready Bearer t2 {"ready":false}');
  });

  it("refuses a replay over the upload limit and reads error codes", async () => {
    const api = new ApiClient({ storage: null, fetchImpl: async () => Response.json({}) });
    const err = await api.uploadReplay(new Uint8Array(MAX_REPLAY_UPLOAD_BYTES + 1)).catch((e: unknown) => e);
    expect(apiErrorMessage(err, "lobby")).toBe("This replay is too large to share.");
  });
});
