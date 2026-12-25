import {
  type Command,
  CommandKind,
  decodeMessage,
  encodeMessage,
  type HelloMessage,
  MsgType,
  PROTOCOL_VERSION,
  type QuickPingControlMessage,
  type ResumeStateControlMessage,
  type TurnPacket,
  type WelcomeMessage,
} from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_MATCH_STORAGE_KEY,
  ApiClient,
  ApiError,
  ATTEMPT_LIMITS_MS,
  buildDesyncReport,
  bytesToBase64,
  GUEST_TOKEN_STORAGE_KEY,
  loadActiveMatch,
  RelayClient,
  type RelayClientOptions,
  rejectReasonMessage,
  type SocketLike,
  STALL_THRESHOLD_MS,
  type StorageLike,
  saveActiveMatch,
} from "../src/net/index.ts";
import { type BootElement, joinStateText, showBootText } from "../src/ui/boot-screen.ts";

class FakeSocket implements SocketLike {
  readonly url: string;
  binaryType = "blob";
  readyState = 0; // CONNECTING
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: (string | Uint8Array | ArrayBuffer)[] = [];
  closeCalls: { code?: number; reason?: string }[] = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3; // CLOSED
  }

  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  emitJson(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  emitBinary(bytes: Uint8Array, asArrayBuffer = false): void {
    const payload = asArrayBuffer ? bytes.slice().buffer : bytes;
    this.onmessage?.({ data: payload });
  }

  emitClose(code = 1006, reason = "dropped"): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  const cancelled: number[] = [];
  return {
    scheduled,
    cancelled,
    setTimer: (fn: () => void, ms: number): number => {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle: unknown): void => {
      const id = handle as number;
      if (scheduled.delete(id)) cancelled.push(id);
    },
    runNext(): number | null {
      const first = scheduled.entries().next();
      if (first.done) return null;
      const [id, entry] = first.value;
      scheduled.delete(id);
      entry.fn();
      return entry.ms;
    },
  };
}

const WELCOME_MSG: WelcomeMessage = {
  type: "welcome",
  playerId: 1,
  descriptor: {
    v: 1,
    matchId: "m1",
    versions: { sim: 5, protocol: PROTOCOL_VERSION, content: 1 },
    seed: 42,
    mode: "1v1",
    map: { id: "procedural", hash: 0 },
    slots: [
      { slot: 0, team: 0, leader: "terra", controller: "human" },
      { slot: 1, team: 1, leader: "mara", controller: "human" },
    ],
    rules: { disasters: "off", startingSupply: 600, allowUnitlessTerraform: true, fog: false },
  },
  resumeToken: "",
  tickHz: 20,
  inputDelayTicks: 4,
  hashIntervalTicks: 50,
  startTick: 0,
};

const MOVE_CMD: Command = {
  kind: CommandKind.Move,
  player: 1,
  flags: 0,
  units: [10, 11],
  x: 65536 * 20,
  y: 65536 * 30,
};

describe("base64 helpers", () => {
  it("encodes empty, short boundary and multi-megabyte buffers", () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe("");
    for (const len of [1, 2, 3, 4, 5, 17, 64, 1_250_003]) {
      const src = new Uint8Array(len);
      for (let i = 0; i < len; i++) src[i] = (i * 131 + (i >> 8) + 13) & 0xff;
      expect(bytesToBase64(src)).toBe(Buffer.from(src).toString("base64"));
    }
  });
});

describe("rejectReasonMessage", () => {
  it("maps version mismatches and known reasons to user-friendly strings", () => {
    expect(rejectReasonMessage("protocol_mismatch")).toBe("Version mismatch — refresh to update.");
    expect(rejectReasonMessage("sim_mismatch")).toBe("Version mismatch — refresh to update.");
    expect(rejectReasonMessage("content_mismatch")).toBe("Version mismatch — refresh to update.");
    expect(rejectReasonMessage("match_full")).toBe("Match is full.");
    expect(rejectReasonMessage("bad_token")).toContain("token");
    expect(rejectReasonMessage("match_not_found")).toBe("Match not found.");
    expect(rejectReasonMessage("unknown_code")).toContain("unknown_code");
  });
});

describe("RelayClient", () => {
  it("connects with match query param, sends hello, handles welcome and persists active match", () => {
    const sockets: FakeSocket[] = [];
    const storage = createMemoryStorage();
    let welcomed: WelcomeMessage | null = null;
    const states: string[] = [];

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "abc 123",
      token: "tok-xyz",
      simVersion: 5,
      contentVersion: 0xdeadbeef,
      clientBuild: "test-build",
      sessionStorage: storage,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onWelcome: (msg) => {
        welcomed = msg;
      },
      onStateChange: (s) => states.push(s),
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe("ws://localhost:8080/ws?match=abc%20123");
    expect(sockets[0].binaryType).toBe("arraybuffer");

    sockets[0].emitOpen();
    expect(sockets[0].sent).toHaveLength(1);
    const hello = JSON.parse(sockets[0].sent[0] as string) as HelloMessage;
    expect(hello).toMatchObject({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      simVersion: 5,
      contentVersion: 0xdeadbeef,
      matchId: "abc 123",
      token: "tok-xyz",
      clientBuild: "test-build",
    });

    sockets[0].emitJson(WELCOME_MSG);
    expect(welcomed).toEqual(WELCOME_MSG);
    expect(client.state).toBe("connected");
    expect(client.playerId).toBe(1);
    expect(client.inputDelayTicks).toBe(4);
    expect(states).toEqual(["connecting", "connected"]);

    expect(storage.data.has(ACTIVE_MATCH_STORAGE_KEY)).toBe(true);
    expect(loadActiveMatch(storage)).toEqual({
      matchId: "abc 123",
      relayUrl: "ws://localhost:8080/ws",
      token: "tok-xyz",
      playerId: 1,
      simVersion: 5,
      contentVersion: 0xdeadbeef,
      resumeToken: "",
      mapId: WELCOME_MSG.descriptor.map.id,
    });
  });

  it("appends match with & when relayUrl already has query parameters", () => {
    const sockets: FakeSocket[] = [];
    const client = new RelayClient({
      relayUrl: "wss://relay.example/ws?region=us",
      matchId: "m1",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: createMemoryStorage(),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    client.connect();
    expect(sockets[0].url).toBe("wss://relay.example/ws?region=us&match=m1");
  });

  it("handles reject cleanly without reconnecting and clears stored active match", () => {
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();
    const storage = createMemoryStorage();
    let rejectText = "";

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m1",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: storage,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onReject: (_msg, friendly) => {
        rejectText = friendly;
      },
    });

    client.connect();
    sockets[0].emitOpen();
    sockets[0].emitJson({ type: "reject", reason: "sim_mismatch" });
    sockets[0].emitClose(4002, "sim_mismatch");

    expect(client.state).toBe("rejected");
    expect(rejectText).toBe("Version mismatch — refresh to update.");
    expect(timers.scheduled.size).toBe(0);
    expect(loadActiveMatch(storage)).toBeNull();
  });

  it("handles binary Turn, Submit, Hash, Ping auto-reply, and Pong RTT calculation", () => {
    const sockets: FakeSocket[] = [];
    let clock = 1000;
    const turns: TurnPacket[] = [];
    const rtts: number[] = [];

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m1",
      simVersion: 5,
      contentVersion: 1,
      now: () => clock,
      sessionStorage: createMemoryStorage(),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onTurn: (t) => turns.push(t),
      onRtt: (rtt) => rtts.push(rtt),
    });

    client.connect();
    const ws = sockets[0];
    ws.emitOpen();
    ws.emitJson(WELCOME_MSG);
    ws.emitJson({ type: "start", startTick: 0, players: [0, 1] });

    // Submit & Hash outbound
    expect(client.submit(7, [MOVE_CMD])).toBe(true);
    const submitMsg = decodeMessage(ws.sent[2] as Uint8Array);
    expect(submitMsg).toEqual({ type: MsgType.Submit, targetTick: 7, commands: [MOVE_CMD] });

    expect(client.sendHash(50, 0xabcdef12)).toBe(true);
    const hashMsg = decodeMessage(ws.sent[3] as Uint8Array);
    expect(hashMsg).toEqual({ type: MsgType.Hash, tick: 50, hash: 0xabcdef12 });

    // Heartbeat Ping -> Pong RTT
    clock = 1200;
    expect(client.sendHeartbeat()).toBe(true);
    const sentPing = decodeMessage(ws.sent[4] as Uint8Array);
    expect(sentPing.type).toBe(MsgType.Ping);
    if (sentPing.type !== MsgType.Ping) return;

    clock = 1247;
    ws.emitBinary(encodeMessage({ type: MsgType.Pong, nonce: 999999 })); // Unknown nonce ignored
    expect(rtts).toEqual([]);
    ws.emitBinary(encodeMessage({ type: MsgType.Pong, nonce: sentPing.nonce }), true); // ArrayBuffer path
    expect(rtts).toEqual([47]);
    expect(client.lastRttMs).toBe(47);

    // Server Ping -> immediate Pong reply
    ws.emitBinary(encodeMessage({ type: MsgType.Ping, nonce: 77 }));
    const autoPong = decodeMessage(ws.sent[5] as Uint8Array);
    expect(autoPong).toEqual({ type: MsgType.Pong, nonce: 77 });

    // Inbound Turn (both Uint8Array and ArrayBuffer)
    ws.emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [MOVE_CMD] }));
    ws.emitBinary(encodeMessage({ type: MsgType.Turn, tick: 1, commands: [] }), true);
    expect(turns.map((t) => t.tick)).toEqual([0, 1]);
    expect(turns[0].commands).toEqual([MOVE_CMD]);
    expect(client.highestTurnTick).toBe(1);
  });

  it("handles inputDelay updates and checkStall threshold accurately", () => {
    const sockets: FakeSocket[] = [];
    let clock = 5000;
    const delays: number[] = [];

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m1",
      simVersion: 5,
      contentVersion: 1,
      now: () => clock,
      sessionStorage: createMemoryStorage(),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onInputDelay: (m) => delays.push(m.ticks),
    });

    client.connect();
    const ws = sockets[0];
    ws.emitOpen();
    ws.emitJson(WELCOME_MSG);
    expect(client.checkStall(clock + 1000)).toBe(false); // Not started yet

    ws.emitJson({ type: "start", startTick: 0, players: [0, 1] });
    ws.emitJson({ type: "inputDelay", ticks: 6 });
    expect(delays).toEqual([6]);
    expect(client.inputDelayTicks).toBe(6);

    expect(client.checkStall(clock + STALL_THRESHOLD_MS)).toBe(false);
    expect(client.checkStall(clock + STALL_THRESHOLD_MS + 1)).toBe(true);

    clock += 400;
    ws.emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    expect(client.checkStall(clock + 100)).toBe(false);
  });

  it("reports the input delay of a reconnect's welcome, which may have changed meanwhile", () => {
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();
    const delays: number[] = [];
    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m1",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: createMemoryStorage(),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onInputDelay: (m) => delays.push(m.ticks),
    });

    client.connect();
    sockets[0].emitOpen();
    sockets[0].emitJson(WELCOME_MSG);
    expect(delays).toEqual([]); // The sim is created with the first welcome's delay.

    sockets[0].emitClose();
    timers.runNext();
    sockets[1].emitOpen();
    sockets[1].emitJson({ ...WELCOME_MSG, inputDelayTicks: 7 });
    expect(delays).toEqual([7]);
    expect(client.inputDelayTicks).toBe(7);
    client.close();
  });

  it("reconnects with backoff, resumes, takes the history from tick 0 and sends caughtUp", () => {
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();
    const directTurns: TurnPacket[] = [];
    const resumed: ResumeStateControlMessage[] = [];

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m-reconnect",
      token: "tok",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      random: () => 0.5,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onTurn: (t) => directTurns.push(t),
      onResume: (meta) => resumed.push(meta),
    });

    client.connect();
    sockets[0].emitOpen();
    sockets[0].emitJson(WELCOME_MSG);
    sockets[0].emitJson({ type: "start", startTick: 0, players: [0, 1] });
    sockets[0].emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    expect(directTurns).toHaveLength(1);

    // The first retry comes soon.
    sockets[0].emitClose();
    expect(client.state).toBe("reconnecting");
    const delay1 = timers.runNext();
    expect(delay1).toBe(700);
    expect(sockets).toHaveLength(2);

    // Dropped again before resumeState: the next wait is longer.
    sockets[1].emitOpen();
    const resumeHello1 = JSON.parse(sockets[1].sent[0] as string) as HelloMessage;
    expect(resumeHello1.resume).toBe(true);
    expect(resumeHello1.playerId).toBe(1);
    sockets[1].emitJson(WELCOME_MSG);
    sockets[1].emitClose();
    const delay2 = timers.runNext();
    expect(delay2).toBe(1000);
    expect(sockets).toHaveLength(3);

    sockets[2].emitOpen();
    sockets[2].emitJson(WELCOME_MSG);

    // We hold turn 0, so we asked from 1; a relay that answers from 0 means a rebuild.
    expect(sockets[2].url).toBe("ws://localhost:8080/ws?match=m-reconnect&from=1");
    sockets[2].emitJson({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 12 });
    expect(resumed).toHaveLength(0);
    sockets[2].emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    expect(resumed).toHaveLength(1);
    expect(resumed[0].currentTurn).toBe(12);
    expect(client.reconnectAttempts).toBe(0);

    // The history, then live turns: each the next tick from 0.
    for (let tick = 1; tick <= 13; tick++) {
      sockets[2].emitBinary(encodeMessage({ type: MsgType.Turn, tick, commands: [] }));
    }
    expect(directTurns.slice(1).map((t) => t.tick)).toEqual([...Array(14).keys()]);

    // sendCaughtUp emits JSON control frame
    expect(client.sendCaughtUp(13, 0x55667788)).toBe(true);
    expect(JSON.parse(sockets[2].sent[2] as string)).toEqual({
      type: "caughtUp",
      tick: 13,
      hash: 0x55667788,
    });

    // Unexpected close followed by close() cancels pending reconnect timer
    sockets[2].emitClose();
    expect(timers.scheduled.size).toBe(1);
    client.close();
    expect(timers.scheduled.size).toBe(0);
    expect(client.state).toBe("closed");
  });

  it("handles quickPing", () => {
    const sockets: FakeSocket[] = [];
    const pings: QuickPingControlMessage[] = [];

    const client = new RelayClient({
      relayUrl: "ws://localhost:8080/ws",
      matchId: "m-ping",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: createMemoryStorage(),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      onQuickPing: (p) => pings.push(p),
    });

    client.connect();
    const ws = sockets[0];
    ws.emitOpen();
    ws.emitJson(WELCOME_MSG);

    expect(client.sendQuickPing("terraform", 64, 96)).toBe(true);
    expect(JSON.parse(ws.sent[2] as string)).toEqual({
      type: "quickPing",
      kind: "terraform",
      x: 64,
      y: 96,
    });

    ws.emitJson({ type: "quickPing", playerId: 0, kind: "attack", x: 10, y: 20, tick: 55 });
    expect(pings).toEqual([{ type: "quickPing", playerId: 0, kind: "attack", x: 10, y: 20, tick: 55 }]);
  });
});

/** A seated client whose sockets, turns and `resumeState`s the test sees. */
function seated(opts: Partial<RelayClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const timers = createFakeTimers();
  const storage = createMemoryStorage();
  const turns: number[] = [];
  const resumed: ResumeStateControlMessage[] = [];
  const kept: [number, number][] = [];
  let gaveUp = 0;
  const client = new RelayClient({
    relayUrl: "ws://relay/ws",
    matchId: "m1",
    token: "tok",
    simVersion: 5,
    contentVersion: 1,
    sessionStorage: storage,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    onTurn: (t) => turns.push(t.tick),
    onResume: (meta) => resumed.push(meta),
    onKeep: (meta, from) => kept.push([from, meta.currentTurn]),
    onGaveUp: () => gaveUp++,
    ...opts,
  });
  const socket = () => sockets[sockets.length - 1] as FakeSocket;
  const turn = (...ticks: number[]) => {
    for (const tick of ticks) socket().emitBinary(encodeMessage({ type: MsgType.Turn, tick, commands: [] }));
  };
  const welcome = () => {
    socket().emitOpen();
    socket().emitJson(WELCOME_MSG);
  };
  const resumeState = (currentTurn: number, data: string | null = null) =>
    socket().emitJson({ type: "resumeState", tick: 0, hash: 0, data, currentTurn });
  const hello = () => JSON.parse(socket().sent[0] as string) as HelloMessage;
  const from = () => new URL(socket().url).searchParams.get("from");
  /** Drops the socket and lets the retry open the next one. */
  const reconnect = () => {
    socket().emitClose();
    timers.runNext();
    welcome();
  };
  client.connect();
  welcome();
  return {
    client,
    sockets,
    socket,
    timers,
    storage,
    turns,
    resumed,
    kept,
    from,
    reconnect,
    turn,
    welcome,
    resumeState,
    hello,
    gaveUp: () => gaveUp,
  };
}

describe("RelayClient failures (ADR-0036 §3)", () => {
  it("rebuilds at once after an unexpected tick, and gives up after the second", () => {
    const t = seated();
    t.turn(0, 1, 3);
    expect(t.turns).toEqual([0, 1]);
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0].closeCalls).toHaveLength(1);
    expect(t.client.state).toBe("reconnecting");
    // No retry is waiting: what runs is the limit on the attempt.
    expect([...t.timers.scheduled.values()].map((e) => e.ms)).toEqual([ATTEMPT_LIMITS_MS[0]]);

    t.welcome();
    expect(t.hello()).toMatchObject({ resume: true });
    t.resumeState(3);
    expect(t.resumed).toHaveLength(1);
    t.turn(0, 1, 2);
    // Neither a caughtUp nor a later resync resets the count.
    t.client.sendCaughtUp(3, 1);
    t.resumeState(3);
    t.turn(0, 1, 2, 2);
    expect(t.client.gaveUp).toBe(true);
    expect(t.gaveUp()).toBe(1);
    expect(t.client.state).toBe("closed");
    expect(t.socket().closeCalls).toHaveLength(1);
    expect(t.sockets).toHaveLength(2);
    expect(t.timers.scheduled.size).toBe(0);
    // The saved session stays, so a reload can still resume.
    expect(loadActiveMatch(t.storage)).not.toBeNull();
    t.client.connect();
    t.client.reportFailure();
    expect(t.sockets).toHaveLength(2);
    expect(t.gaveUp()).toBe(1);
  });

  it("counts a worker's fatal error, also while already reconnecting", () => {
    const t = seated();
    t.socket().emitClose();
    expect(t.timers.scheduled.size).toBe(1);
    t.client.reportFailure();
    expect([...t.timers.scheduled.values()].map((e) => e.ms)).toEqual([ATTEMPT_LIMITS_MS[0]]);
    expect(t.sockets).toHaveLength(2);
    t.client.reportFailure();
    expect(t.client.gaveUp).toBe(true);
    expect(t.sockets).toHaveLength(2);
  });

  it("treats a turn before resumeState as a fault", () => {
    const t = seated();
    t.socket().emitClose();
    t.timers.runNext();
    t.welcome();
    t.turn(0);
    expect(t.turns).toEqual([]);
    expect(t.sockets).toHaveLength(3);
  });

  it("ignores the turns behind a resumeState with data until the next one", () => {
    const t = seated();
    t.turn(0, 1);
    t.socket().emitClose();
    t.timers.runNext();
    t.welcome();
    t.resumeState(10, "AAAA");
    t.turn(5, 6);
    expect(t.turns).toEqual([0, 1]);
    expect(t.client.resuming).toBe(true);
    expect(t.sockets).toHaveLength(2);
    t.resumeState(10);
    t.turn(0, 1);
    expect(t.turns).toEqual([0, 1, 0, 1]);
    expect(t.client.resuming).toBe(false);
    expect(t.client.gaveUp).toBe(false);
  });

  it("gives up on screen when the relay refuses the rebuild a failure asked for", () => {
    const t = seated();
    t.turn(1);
    t.socket().emitOpen();
    t.socket().emitJson({ type: "reject", reason: "match_ended" });
    expect(t.client.gaveUp).toBe(true);
    expect(t.gaveUp()).toBe(1);
  });

  it("gives up at once when the match is over and nothing can restore the sim", () => {
    const t = seated();
    t.socket().emitJson({ type: "matchEnd", reason: "time_limit", winnerTeam: -1, tick: 9 });
    t.client.reportFailure();
    expect(t.client.gaveUp).toBe(true);
    expect(t.sockets).toHaveLength(1);
  });
});

describe("RelayClient keeps the sim (ADR-0036 §1)", () => {
  it("asks for the first turn it has not received, and never stores it", () => {
    const t = seated();
    expect(t.from()).toBeNull();
    t.turn(0, 1, 2);
    const stored = JSON.stringify([...t.storage.data]);
    t.reconnect();
    expect(t.from()).toBe("3");
    expect(JSON.stringify([...t.storage.data])).toBe(stored);
    expect(t.client.resuming).toBe(true);
  });

  it("counts turns received during a rebuild, not the currentTurn announced", () => {
    const t = seated();
    t.turn(0);
    t.reconnect();
    t.resumeState(100);
    t.turn(0, 1, 2, 3);
    t.reconnect();
    expect(t.from()).toBe("4");
  });

  it("rebuilds at once when it asked for nothing", () => {
    const t = seated();
    t.reconnect();
    expect(t.from()).toBeNull();
    t.resumeState(5);
    expect(t.resumed).toHaveLength(1);
    expect(t.kept).toEqual([]);
  });

  it("keeps the sim when the first turn is the one it asked for, also a live one", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(3);
    expect(t.resumed).toEqual([]);
    expect(t.client.resuming).toBe(true);
    t.turn(3, 4);
    expect(t.kept).toEqual([[3, 3]]);
    expect(t.resumed).toEqual([]);
    expect(t.turns).toEqual([0, 1, 2, 3, 4]);
    expect(t.client.resuming).toBe(false);
    expect(t.client.reconnectAttempts).toBe(0);
    expect(t.client.highestTurnTick).toBe(4);
  });

  it("rebuilds when the relay answers from turn 0", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8);
    t.turn(0, 1);
    expect(t.resumed).toHaveLength(1);
    expect(t.kept).toEqual([]);
    expect(t.turns).toEqual([0, 1, 2, 0, 1]);
    expect(t.client.gaveUp).toBe(false);
    expect(t.sockets).toHaveLength(2);
  });

  it("keeps the sim when matchEnd arrives first, as nothing was missed", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(3);
    t.socket().emitJson({ type: "matchEnd", reason: "time_limit", winnerTeam: -1, tick: 3 });
    expect(t.kept).toEqual([[3, 3]]);
    expect(t.resumed).toEqual([]);
  });

  it("treats any other first turn as a failure, and rebuilds without from", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8);
    t.turn(5);
    expect(t.sockets).toHaveLength(3);
    expect(t.from()).toBeNull();
    t.welcome();
    t.resumeState(8);
    expect(t.resumed).toHaveLength(1);
    expect(t.kept).toEqual([]);
  });

  it("reconnects without from when the worker fails between asking and deciding", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8);
    const asked = t.socket();
    t.client.reportFailure();
    expect(t.sockets).toHaveLength(3);
    expect(asked.onmessage).toBeNull();
    expect(t.from()).toBeNull();
    t.welcome();
    t.resumeState(8);
    t.turn(0);
    expect(t.resumed).toHaveLength(1);
    expect(t.kept).toEqual([]);
    // Later drops keep asking for everything.
    t.reconnect();
    expect(t.from()).toBeNull();
  });

  it("rebuilds for a resync, also while waiting for the first turn", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8);
    t.resumeState(9);
    expect(t.resumed.map((m) => m.currentTurn)).toEqual([9]);
    t.turn(0, 1);
    expect(t.kept).toEqual([]);
    expect(t.turns).toEqual([0, 1, 2, 0, 1]);
    expect(t.client.gaveUp).toBe(false);
  });

  it("rebuilds from turn 0 behind a resumeState with data, without waiting for another", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8, "AAAA");
    t.turn(0, 1);
    expect(t.resumed.map((m) => m.data)).toEqual(["AAAA", null]);
    expect(t.turns).toEqual([0, 1, 2, 0, 1]);
    expect(t.client.resuming).toBe(false);
    expect(t.kept).toEqual([]);
  });

  it("does not take turns after a resumeState with data as an answer", () => {
    const t = seated();
    t.turn(0, 1, 2);
    t.reconnect();
    t.resumeState(8, "AAAA");
    t.turn(3, 4);
    expect(t.turns).toEqual([0, 1, 2]);
    expect(t.kept).toEqual([]);
    t.resumeState(8);
    t.turn(0);
    expect(t.turns).toEqual([0, 1, 2, 0]);
    expect(t.kept).toEqual([]);
    expect(t.resumed).toHaveLength(2);
    expect(t.client.gaveUp).toBe(false);
  });
});

/** Timers that fire in order as the clock passes them. */
function createClock() {
  let now = 1000;
  let nextId = 1;
  const due = new Map<number, { fn: () => void; at: number }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number): number => {
      const id = nextId++;
      due.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (handle: unknown): void => {
      due.delete(handle as number);
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const [next] = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    /** The page sleeps: every timer is overdue when it wakes. */
    freeze(ms: number): void {
      now += ms;
      const overdue = [...due].filter(([, t]) => t.at <= now);
      for (const [id, t] of overdue) {
        due.delete(id);
        t.fn();
      }
    },
  };
}

describe("RelayClient and notices it may not know (ADR-0038)", () => {
  const unknown = { type: "somethingNew", slot: 1, takeoverInMs: 5000 };
  const quietNotice = { type: "playerQuiet", slot: 0, takeoverInMs: 6980 };

  it("ignores an unknown message type: no error, reply or reconnect", () => {
    const errors: Error[] = [];
    const t = seated({ onError: (err) => errors.push(err) });
    t.turn(0, 1);
    const sent = t.socket().sent.length;
    t.socket().emitJson(unknown);
    expect(errors).toEqual([]);
    expect(t.socket().sent).toHaveLength(sent);
    expect(t.socket().closeCalls).toEqual([]);
    expect(t.sockets).toHaveLength(1);
    t.turn(2);
    expect(t.turns).toEqual([0, 1, 2]);
  });

  for (const [name, notice] of [
    ["an unknown message", unknown],
    ["playerQuiet", quietNotice],
  ] as const) {
    it(`leaves it open whether the sim is kept when ${name} comes between resumeState and the first turn`, () => {
      for (const first of [3, 0]) {
        const t = seated();
        t.turn(0, 1, 2);
        t.reconnect();
        t.resumeState(8);
        t.socket().emitJson(notice);
        expect([t.kept, t.resumed, t.client.resuming]).toEqual([[], [], true]);
        t.turn(first);
        expect(t.kept).toEqual(first === 3 ? [[3, 8]] : []);
        expect(t.resumed).toHaveLength(first === 0 ? 1 : 0);
        expect(t.sockets).toHaveLength(2);
      }
    });
  }

  it("hands playerQuiet on, and reports a malformed one without dropping the socket", () => {
    const notices: unknown[] = [];
    const errors: Error[] = [];
    const t = seated({ onPlayerQuiet: (msg) => notices.push(msg), onError: (err) => errors.push(err) });
    t.socket().emitJson(quietNotice);
    expect(notices).toEqual([quietNotice]);
    t.socket().emitJson({ ...quietNotice, slot: 8 });
    expect(notices).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(t.sockets).toHaveLength(1);
  });
});

describe("RelayClient dead links and retries (ADR-0036 §4)", () => {
  function linked(opts: Partial<RelayClientOptions> = {}) {
    const clock = createClock();
    let botsStopped = 0;
    const t = seated({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      random: () => 0.5,
      onBotHostEnd: () => botsStopped++,
      ...opts,
    });
    const pings = () =>
      t.socket().sent.filter((f) => typeof f !== "string" && (f as Uint8Array)[0] === MsgType.Ping).length;
    /** Advances until the next socket is opened and says how long that took. */
    const untilNextSocket = () => {
      const count = t.sockets.length;
      let ms = 0;
      for (; t.sockets.length === count && ms < 60_000; ms += 50) clock.advance(50);
      return ms;
    };
    return { ...t, clock, pings, untilNextSocket, botsStopped: () => botsStopped };
  }

  it.each([
    ["a running match", true],
    ["a room that has not started", false],
  ])("abandons a socket silent for 5 s in %s, without waiting for onclose", (_name, started) => {
    const t = linked();
    if (started) {
      t.socket().emitJson({ type: "start", startTick: 0, players: [0, 1] });
      t.turn(0);
    }
    t.clock.advance(4000);
    // Any frame counts.
    t.socket().emitBinary(encodeMessage({ type: MsgType.Ping, nonce: 1 }));
    t.clock.advance(4999);
    expect(t.client.state).toBe("connected");
    t.clock.advance(1);
    expect(t.client.state).toBe("reconnecting");
    expect(t.sockets[0]?.closeCalls).toHaveLength(1);
    expect(t.sockets[0]?.onclose).toBeNull();
    expect(t.botsStopped()).toBe(1);
    // A player sends no ping of its own to ask for a frame: the one after `welcome`, and the PONG.
    expect(t.sockets[0]?.sent.filter((f) => typeof f !== "string")).toHaveLength(2);
    t.untilNextSocket();
    expect(t.sockets).toHaveLength(2);
  });

  it("asks for a frame after 2 s of silence as a spectator, and abandons after 5 s", () => {
    const t = linked({ role: "spectator" });
    // The one after `welcome`.
    expect(t.pings()).toBe(1);
    t.clock.advance(1000);
    expect(t.pings()).toBe(1);
    t.clock.advance(1000);
    expect(t.pings()).toBe(2);
    t.clock.advance(3000);
    expect(t.client.state).toBe("reconnecting");
  });

  it("starts the count again, with a PING, when a check runs late", () => {
    const t = linked();
    t.clock.advance(3000);
    t.clock.freeze(60_000);
    expect(t.client.state).toBe("connected");
    // The one after `welcome`, and one for the late check.
    expect(t.pings()).toBe(2);
    t.clock.advance(4000);
    expect(t.client.state).toBe("connected");
    t.clock.advance(1000);
    expect(t.client.state).toBe("reconnecting");
  });

  it("stops watching once the match ends", () => {
    const t = linked();
    t.socket().emitJson({ type: "matchEnd", reason: "time_limit", winnerTeam: -1, tick: 9 });
    t.clock.advance(60_000);
    expect(t.socket().closeCalls).toEqual([]);
  });

  it("drops a hung reconnect after 5, 10, then 15 s", () => {
    const t = linked();
    t.socket().emitClose();
    t.untilNextSocket();
    for (const limit of [5000, 10_000, 15_000, 15_000]) {
      const hung = t.socket();
      t.clock.advance(limit - 1);
      expect(hung.closeCalls).toEqual([]);
      t.clock.advance(1);
      expect(hung.closeCalls).toHaveLength(1);
      expect(hung.onclose).toBeNull();
      t.untilNextSocket();
    }
    // A welcome ends the row.
    t.welcome();
    t.socket().emitClose();
    t.untilNextSocket();
    t.clock.advance(5000);
    expect(t.socket().closeCalls).toHaveLength(1);
  });

  it("does not count its own wait before hello against the attempt", async () => {
    let loaded: (v: unknown) => void = () => {};
    const helloAfter = new Promise((resolve) => {
      loaded = resolve;
    });
    const t = linked({ resume: true, helloAfter });
    // `seated` has already answered; drop before the page finished loading.
    t.socket().emitClose();
    t.untilNextSocket();
    const waiting = t.socket();
    waiting.emitOpen();
    t.clock.advance(30_000);
    expect(waiting.closeCalls).toEqual([]);
    loaded(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.clock.advance(5000);
    expect(waiting.closeCalls).toHaveLength(1);
  });

  it.each([
    [0, [200, 750, 1500, 1500], 4000],
    [0.999999, [1200, 1250, 2500, 2500], 5000],
  ])("retries at once-ish, then 1 s, then 2 s, and 4-5 s after 30 s (random %f)", (r, first, late) => {
    const t = linked({ random: () => r });
    t.socket().emitClose();
    const waits: number[] = [];
    const started = t.clock.now();
    while (t.clock.now() - started < 45_000) {
      waits.push(t.untilNextSocket());
      t.socket().emitClose();
    }
    const near = (ms: number) => Math.ceil(ms / 50) * 50;
    expect(waits.slice(0, 4)).toEqual(first.map(near));
    expect(waits.at(-1)).toBe(near(late));
  });

  it("tries at once when the browser is online again", () => {
    const t = linked();
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(1);
    t.socket().emitClose();
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(2);
    // Also in place of an attempt that hangs.
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(3);
    expect(t.sockets[1]?.closeCalls).toHaveLength(1);
    t.client.close();
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(3);
  });
});

describe("RelayClient paths (ADR-0039 §1)", () => {
  function paths(opts: Partial<RelayClientOptions> = {}) {
    const clock = createClock();
    const sockets: FakeSocket[] = [];
    const client = new RelayClient({
      relayUrl: "ws://relay/ws",
      matchId: "m1",
      token: "tok",
      simVersion: 5,
      contentVersion: 1,
      sessionStorage: null,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      random: () => 0.5,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      ...opts,
    });
    const socket = () => sockets[sockets.length - 1] as FakeSocket;
    /** "ws" or "new" for every socket opened since the last call. */
    let seen = 0;
    const opened = () => {
      const kinds = sockets.slice(seen).map((s) => (/\/ws\/\d+$/.test(new URL(s.url).pathname) ? "new" : "ws"));
      seen = sockets.length;
      return kinds;
    };
    const n = (ws: FakeSocket) => Number(new URL(ws.url).pathname.split("/")[2]);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const untilNextSocket = async () => {
      const count = sockets.length;
      for (let ms = 0; sockets.length === count && ms < 25_000; ms += 50) {
        clock.advance(50);
        await settle();
      }
      expect(sockets).toHaveLength(count + 1);
    };
    /** `count` attempts that fail, each followed by the next one. */
    const fail = async (count: number) => {
      for (let i = 0; i < count; i++) {
        socket().emitClose();
        await untilNextSocket();
      }
    };
    const welcome = () => {
      socket().emitOpen();
      socket().emitJson(WELCOME_MSG);
    };
    /** Connects, returns from a drop on a new path, and has the resume answered. Leaves `opened()` empty. */
    const welcomedOnNewPath = async () => {
      client.connect();
      // A spectator's first attempt needs no ticket, so this is the same for both.
      welcome();
      await fail(2);
      welcome();
      socket().emitJson({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 0 });
      expect(Number.isInteger(n(socket()))).toBe(true);
      opened();
    };
    /** Fails attempts on new paths until the newest one is on `/ws`. */
    const failUntilWs = async () => {
      for (let i = 0; i < 40 && (i === 0 || Number.isInteger(n(socket()))); i++) await fail(1);
      expect(Number.isInteger(n(socket()))).toBe(false);
    };
    return {
      client,
      clock,
      sockets,
      socket,
      opened,
      n,
      settle,
      untilNextSocket,
      fail,
      welcome,
      welcomedOnNewPath,
      failUntilWs,
    };
  }

  it.each([
    ["a first join", {}],
    ["a resume after a reload", { resume: true }],
    ["a spectator", { role: "spectator" as const, refreshTicket: async () => "fresh" }],
  ])("starts %s on /ws and alternates", async (_name, opts) => {
    const t = paths(opts);
    t.client.connect();
    await t.fail(4);
    expect(t.opened()).toEqual(["ws", "new", "ws", "new", "ws"]);
  });

  it("alternates after attempts that hang, too", async () => {
    const t = paths();
    t.client.connect();
    for (let i = 0; i < 3; i++) await t.untilNextSocket();
    expect(t.opened()).toEqual(["ws", "new", "ws", "new"]);
  });

  it.each([
    ["a player", {}],
    ["a spectator", { role: "spectator" as const, refreshTicket: async () => "fresh" }],
  ])("starts again on /ws after %s loses a socket welcomed on /ws", async (_name, opts) => {
    const t = paths(opts);
    t.client.connect();
    t.welcome();
    await t.fail(2);
    expect(t.opened()).toEqual(["ws", "ws", "new"]);
    // `/ws` got through: the attempt after the next one.
    await t.fail(1);
    t.welcome();
    await t.fail(3);
    expect(t.opened()).toEqual(["ws", "ws", "new", "ws"]);
    // Silence, not a close, also counts.
    t.welcome();
    await t.untilNextSocket();
    expect(t.opened()).toEqual(["ws"]);
  });

  it.each([
    ["on a live socket", 0],
    ["while the last attempt was on /ws", 1],
    ["while the last attempt was on a new path", 2],
  ])("takes /ws after a sim failure %s, after a welcome on /ws", async (_name, retries) => {
    const t = paths();
    t.client.connect();
    t.welcome();
    await t.fail(retries);
    t.opened();
    t.client.reportFailure();
    await t.fail(1);
    expect(t.opened()).toEqual(["ws", "new"]);
  });

  it.each([
    ["a player", {}],
    ["a spectator", { role: "spectator" as const, refreshTicket: async () => "fresh" }],
  ])("keeps %s welcomed on a new path on new ones for 30 s, then alternates from /ws", async (_name, opts) => {
    const t = paths(opts);
    await t.welcomedOnNewPath();
    const lostAt = t.clock.now();
    const attempts: [number, string][] = [];
    for (let i = 0; i < 30 && t.clock.now() - lostAt < 50_000; i++) {
      await t.fail(1);
      const [kind] = t.opened();
      attempts.push([t.clock.now() - lostAt, kind as string]);
    }
    const before = attempts.filter(([ms]) => ms < 30_000).map(([, kind]) => kind);
    const after = attempts.filter(([ms]) => ms >= 30_000).map(([, kind]) => kind);
    expect(before.length).toBeGreaterThan(10);
    expect(new Set(before)).toEqual(new Set(["new"]));
    expect(after.slice(0, 4)).toEqual(["ws", "new", "ws", "new"]);
  });

  it.each([
    [29_999, "new"],
    [30_000, "ws"],
  ])("takes, %i ms after the loss, a path of kind %s", async (ms, kind) => {
    const t = paths();
    await t.welcomedOnNewPath();
    const lostAt = t.clock.now();
    await t.fail(1);
    t.opened();
    t.socket().emitClose();
    // The retry's timer fires late, at exactly this moment.
    t.clock.freeze(lostAt + ms - t.clock.now());
    expect(t.opened()).toEqual([kind]);
  });

  it("takes a new path for the first attempt after a loss, however late it is made", async () => {
    const t = paths();
    await t.welcomedOnNewPath();
    t.socket().emitClose();
    t.clock.freeze(60_000);
    expect(t.opened()).toEqual(["new"]);
    await t.fail(1);
    expect(t.opened()).toEqual(["ws"]);
  });

  it("starts the next loss on /ws after a welcome on it that followed one on a new path", async () => {
    const t = paths();
    await t.welcomedOnNewPath();
    await t.failUntilWs();
    t.welcome();
    t.socket().emitJson({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 0 });
    t.opened();
    await t.fail(3);
    expect(t.opened()).toEqual(["ws", "new", "ws"]);
  });

  it.each([
    ["on a live socket", 0],
    ["while the last attempt was on a new path", 2],
    ["while the last attempt was on /ws", 0],
  ])("takes a new path after a sim failure %s, after a welcome on a new one", async (name, retries) => {
    const t = paths();
    await t.welcomedOnNewPath();
    await t.fail(retries);
    if (name.endsWith("on /ws")) await t.failUntilWs();
    t.opened();
    t.client.reportFailure();
    expect(t.opened()).toEqual(["new"]);
  });

  it("takes a new path after a sim failure long after an earlier drop", async () => {
    const t = paths();
    await t.welcomedOnNewPath();
    t.clock.freeze(40_000);
    t.client.reportFailure();
    expect(t.opened()).toEqual(["new"]);
  });

  it.each([0, 40_000])("takes a new path after a sim failure with no earlier drop, %i ms on", async (ms) => {
    const t = paths();
    t.client.connect();
    // The first join's first attempt fails: the welcome comes on a new path, and no welcomed socket was ever lost.
    await t.fail(1);
    t.welcome();
    t.opened();
    t.clock.freeze(ms);
    t.client.reportFailure();
    expect(t.opened()).toEqual(["new"]);
  });

  it("takes a new path after losing a welcome on one before the first turn, with 30 s gone", async () => {
    const t = paths();
    t.client.connect();
    t.welcome();
    const lostAt = t.clock.now();
    while (t.clock.now() - lostAt < 35_000) await t.fail(1);
    if (!Number.isInteger(t.n(t.socket()))) await t.fail(1);
    expect(Number.isInteger(t.n(t.socket()))).toBe(true);
    t.opened();
    // Welcomed, and lost again before the relay answered the resume.
    t.welcome();
    await t.fail(1);
    expect(t.opened()).toEqual(["new"]);
    await t.fail(1);
    expect(t.opened()).toEqual(["ws"]);
  });

  it.each([
    ["a new path without a welcome, after one on /ws", false, ["ws"]],
    ["/ws without a welcome, after one on a new path", true, ["new"]],
  ])("is not changed by the open of %s", async (_name, onNew, next) => {
    const t = paths();
    if (onNew) {
      await t.welcomedOnNewPath();
      await t.failUntilWs();
    } else {
      t.client.connect();
      t.welcome();
      await t.fail(2);
    }
    t.socket().emitOpen();
    t.opened();
    t.client.reportFailure();
    expect(t.opened()).toEqual(next);
  });

  it("gets back through /ws when new paths stop working, and starts the next loss there", async () => {
    const t = paths();
    await t.welcomedOnNewPath();
    const lostAt = t.clock.now();
    await t.failUntilWs();
    // The first attempt after 30 s, which comes at most one wait later.
    expect(t.clock.now() - lostAt).toBeGreaterThanOrEqual(30_000);
    expect(t.clock.now() - lostAt).toBeLessThan(36_000);
    expect(t.opened().filter((kind) => kind === "ws")).toHaveLength(1);
    t.welcome();
    expect(t.client.state).toBe("connected");
    await t.fail(2);
    expect(t.opened()).toEqual(["ws", "new"]);
  });

  it.each([
    ["waiting", true],
    ["hanging", false],
  ])("takes a new path for `online` while %s after a welcome on one, also after 30 s", async (_name, waiting) => {
    const t = paths();
    await t.welcomedOnNewPath();
    await t.fail(1);
    if (waiting) t.socket().emitClose();
    t.client.networkBackOnline();
    await t.fail(1);
    expect(t.opened()).toEqual(["new", "new", "new"]);
    await t.failUntilWs();
    t.opened();
    if (waiting) t.socket().emitClose();
    t.client.networkBackOnline();
    await t.fail(2);
    expect(t.opened()).toEqual(["new", "ws", "new"]);
  });

  it.each([
    ["while connected", false],
    ["while waiting to retry", true],
  ])("forgets the new path on a second connect() %s", async (_name, waiting) => {
    const t = paths();
    await t.welcomedOnNewPath();
    if (waiting) t.socket().emitClose();
    else t.client.close();
    t.client.connect();
    await t.fail(2);
    expect(t.opened()).toEqual(["ws", "new", "ws"]);
  });

  it("reads a spectator's 30 s after the ticket refresh, not before it", async () => {
    let hold = false;
    let answer: () => void = () => {};
    const t = paths({
      role: "spectator",
      refreshTicket: () =>
        hold
          ? new Promise((resolve) => {
              answer = () => resolve("fresh");
            })
          : Promise.resolve("fresh"),
    });
    await t.welcomedOnNewPath();
    await t.fail(1);
    t.opened();
    hold = true;
    t.socket().emitClose();
    // The retry starts well inside the 30 s, and its refresh ends after them.
    t.clock.advance(5000);
    t.clock.freeze(30_000);
    answer();
    await t.settle();
    expect(t.opened()).toEqual(["ws"]);
  });

  it("follows the welcome for a spectator's first attempt after a failed ticket refresh, however late", async () => {
    let down = false;
    const t = paths({
      role: "spectator",
      refreshTicket: async () => {
        if (!down) return "fresh";
        down = false;
        throw new Error("api down");
      },
    });
    await t.welcomedOnNewPath();
    down = true;
    t.socket().emitClose();
    t.clock.advance(1000);
    await t.settle();
    expect(t.opened()).toEqual([]);
    t.clock.freeze(40_000);
    await t.settle();
    expect(t.opened()).toEqual(["new"]);
  });

  it("does not count a failed ticket refresh", async () => {
    let down = false;
    const t = paths({
      role: "spectator",
      refreshTicket: async () => {
        if (!down) return "fresh";
        down = false;
        throw new Error("api down");
      },
    });
    t.client.connect();
    await t.fail(1);
    down = true;
    await t.fail(2);
    expect(t.opened()).toEqual(["ws", "new", "ws", "new"]);
  });

  it.each([
    ["waiting", true],
    ["hanging", false],
  ])("takes a new path for `online` while %s, and /ws after it", async (_name, waiting) => {
    const t = paths();
    t.client.connect();
    t.welcome();
    await t.fail(2);
    // The last attempt took a new path, so the timer's next would be /ws.
    expect(t.opened()).toEqual(["ws", "ws", "new"]);
    if (waiting) t.socket().emitClose();
    t.client.networkBackOnline();
    await t.fail(2);
    expect(t.opened()).toEqual(["new", "ws", "new"]);
  });

  it("takes a new path for `online` in place of the first attempt, and /ws after it", async () => {
    const t = paths();
    t.client.connect();
    t.client.networkBackOnline();
    await t.fail(1);
    expect(t.opened()).toEqual(["ws", "new", "ws"]);
  });

  it("takes a new path for each of several `online` events, and /ws once they pause", async () => {
    const t = paths();
    t.client.connect();
    for (let i = 0; i < 3; i++) t.client.networkBackOnline();
    await t.fail(1);
    expect(t.opened()).toEqual(["ws", "new", "new", "new", "ws"]);
  });

  it("takes a new path for a spectator's `online`, also when a refresh made before it fails", async () => {
    const refreshes: { ok: () => void; fail: () => void }[] = [];
    const t = paths({
      role: "spectator",
      refreshTicket: () =>
        new Promise((resolve, reject) => {
          refreshes.push({ ok: () => resolve("fresh"), fail: () => reject(new Error("api down")) });
        }),
    });
    t.client.connect();
    t.welcome();
    t.socket().emitClose();
    t.clock.advance(1000);
    t.client.networkBackOnline();
    expect(refreshes).toHaveLength(2);
    refreshes[0]?.fail();
    await t.settle();
    refreshes[1]?.ok();
    await t.settle();
    expect(t.opened()).toEqual(["ws", "new"]);
  });

  it("does not keep the new path of an `online` whose ticket refresh failed", async () => {
    let down = false;
    const t = paths({
      role: "spectator",
      refreshTicket: async () => {
        if (!down) return "fresh";
        down = false;
        throw new Error("api down");
      },
    });
    t.client.connect();
    await t.fail(1);
    down = true;
    t.client.networkBackOnline();
    await t.settle();
    await t.untilNextSocket();
    expect(t.opened()).toEqual(["ws", "new", "ws"]);
  });

  it.each([
    ["by timer alone", 0],
    ["after an `online` event", 1],
    ["after several `online` events", 3],
  ])("gets back into a relay that serves only /ws %s", async (_name, onlines) => {
    const t = paths();
    t.client.connect();
    t.welcome();
    // The network goes down: every attempt fails.
    await t.fail(3);
    for (let i = 0; i < onlines; i++) t.client.networkBackOnline();
    // It is back: the old relay refuses a new path and seats the player on /ws, at most one timer attempt later.
    let refused = 0;
    while (Number.isInteger(t.n(t.socket())) && refused < 3) {
      await t.fail(1);
      refused++;
    }
    expect(refused).toBeLessThanOrEqual(1);
    t.welcome();
    expect(t.client.state).toBe("connected");
  });

  it("never follows a new path with another by timer while only /ws has welcomed it", async () => {
    const t = paths();
    t.client.connect();
    // Welcomed, so that no first-join limit ends the row.
    t.welcome();
    await t.fail(20);
    for (let i = 0; i < 6; i++) await t.untilNextSocket();
    const kinds = t.opened();
    expect(kinds.length).toBeGreaterThan(25);
    expect(kinds.join(" ")).not.toContain("new new");
  });

  it("never uses a new path twice, after a return or in another client of the page", async () => {
    const used: number[] = [];
    for (let client = 0; client < 2; client++) {
      const t = paths();
      t.client.connect();
      for (let i = 0; i < 2; i++) {
        t.welcome();
        await t.fail(2);
      }
      used.push(...t.sockets.map(t.n).filter(Number.isInteger));
      t.client.close();
    }
    const first = used[0] as number;
    expect(used.length).toBeGreaterThan(4);
    expect(used).toEqual(used.map((_, i) => first + i));
  });

  it("puts the path before the query of the relay URL", async () => {
    const t = paths({ relayUrl: "wss://host/ws?region=eu" });
    t.client.connect();
    t.welcome();
    t.socket().emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    await t.fail(2);
    const urls = t.sockets.map((s) => s.url);
    expect(urls[1]).toBe("wss://host/ws?region=eu&match=m1&from=1");
    expect(urls[2]).toBe(`wss://host/ws/${t.n(t.socket())}?region=eu&match=m1&from=1`);
  });
});

describe("buildDesyncReport", () => {
  it("normalizes unsigned hashes, sorts subHashes, and clones arrays", () => {
    const commands: Command[] = [MOVE_CMD];
    const report = buildDesyncReport({
      matchId: "m-desync",
      tick: 200,
      playerId: 0,
      simVersion: 5,
      contentVersion: 0x12345678,
      seed: -5,
      hashes: [
        { playerId: 0, hash: 0x0000000a },
        { playerId: 1, hash: -1 },
      ],
      commands,
      turns: [{ tick: 199, commands }],
      subHashes: { units: -2, terrain: 42 },
      snapshotBase64: "AAAA",
      userAgent: "VitestAgent/1.0",
      timestamp: "2026-12-19T00:00:00.000Z",
    });

    commands.pop();
    expect(report.schemaVersion).toBe(1);
    expect(report.versions).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      simVersion: 5,
      contentVersion: 0x12345678,
    });
    expect(report.seed).toBe(0xfffffffb);
    expect(report.hashes).toEqual([
      { playerId: 0, hash: 10, hex: "0x0000000a" },
      { playerId: 1, hash: 0xffffffff, hex: "0xffffffff" },
    ]);
    expect(report.commands).toHaveLength(1);
    expect(report.turns[0].commands).toHaveLength(1);
    expect(Object.keys(report.subHashes)).toEqual(["terrain", "units"]);
    expect(report.subHashes).toEqual({ terrain: 42, units: 0xfffffffe });
    expect(report.snapshotBase64).toBe("AAAA");
    expect(report.userAgent).toBe("VitestAgent/1.0");
    expect(report.timestamp).toBe("2026-12-19T00:00:00.000Z");
  });
});

describe("ApiClient", () => {
  it("caches guest tokens and calls all REST endpoints with expected methods, auth, and bodies", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const storage = createMemoryStorage();
    const replayBytes = new Uint8Array([1, 2, 3, 4, 5]);

    const api = new ApiClient({
      baseUrl: "https://api.faultline.test/",
      storage,
      now: () => 1_700_000_000_000,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, init });
        if (url.endsWith("/v1/guests")) {
          return new Response(JSON.stringify({ accountId: "acc-1", token: "guest-tok", displayName: "Ada" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/v1/matches") && init.method === "POST") {
          return new Response(
            JSON.stringify({
              matchId: "match-1",
              joinCode: "ABCD12",
              relayUrl: "wss://relay.faultline.test/ws",
              ticket: "m-tok",
            }),
            { status: 201 },
          );
        }
        if (url.endsWith("/v1/matches/ABCD12/join")) {
          return new Response(
            JSON.stringify({
              matchId: "match-1",
              joinCode: "ABCD12",
              relayUrl: "wss://relay.faultline.test/ws",
              ticket: "j-tok",
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/matches/ABCD12") && init.method === "GET") {
          return new Response(
            JSON.stringify({ matchId: "match-1", joinCode: "ABCD12", relayUrl: "wss://relay.faultline.test/ws" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/queue") && init.method === "POST") {
          return new Response(JSON.stringify({ queueId: "q-9", status: "queued" }), { status: 202 });
        }
        if (url.endsWith("/v1/queue/q-9") && init.method === "GET") {
          return new Response(
            JSON.stringify({
              status: "matched",
              matchId: "match-9",
              relayUrl: "wss://relay.faultline.test/ws",
              ticket: "q-tok",
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/queue/q-9") && init.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/v1/replays") && init.method === "POST") {
          return new Response(JSON.stringify({ id: "rep-1", url: "/v1/replays/rep-1", bytes: 5 }), { status: 201 });
        }
        if (url.endsWith("/v1/replays/rep-1") && init.method === "GET") {
          return new Response(replayBytes, { status: 200 });
        }
        if (url.endsWith("/v1/desync") && init.method === "POST") {
          return new Response(JSON.stringify({ id: "des-1", received: true }), { status: 202 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const g1 = await api.ensureGuest("Ada");
    const g2 = await api.ensureGuest();
    expect(g1.token).toBe("guest-tok");
    expect(g2).toEqual(g1);
    expect(calls).toHaveLength(1);
    expect(storage.data.has(GUEST_TOKEN_STORAGE_KEY)).toBe(true);

    const created = await api.createMatch({ simVersion: 5, contentVersion: 99 });
    expect(created.joinCode).toBe("ABCD12");
    expect(created.ticket).toBe("m-tok");
    expect(new Headers(calls[1].init.headers).get("Authorization")).toBe("Bearer guest-tok");
    expect(JSON.parse(calls[1].init.body as string).versions).toEqual({
      sim: 5,
      protocol: PROTOCOL_VERSION,
      content: 99,
    });

    await api.joinMatch("ABCD12", { simVersion: 5, contentVersion: 99 });
    await api.getMatch("ABCD12");
    const q = await api.enterQueue({ mode: "1v1", simVersion: 5, contentVersion: 99 });
    expect(q.queueId).toBe("q-9");
    expect((await api.pollQueue("q-9")).status).toBe("matched");
    await api.leaveQueue("q-9");

    const up = await api.uploadReplay(replayBytes);
    expect(up.id).toBe("rep-1");
    expect(new Headers(calls[7].init.headers).get("Content-Type")).toBe("application/octet-stream");
    const fetchedReplay = await api.getReplay("rep-1");
    expect(fetchedReplay).toEqual(replayBytes);

    const report = buildDesyncReport({
      matchId: "match-1",
      tick: 50,
      playerId: 0,
      simVersion: 5,
      contentVersion: 99,
      seed: 1,
      hashes: [{ playerId: 0, hash: 123 }],
    });
    expect(await api.submitDesync(report)).toEqual({ id: "des-1", received: true });

    await expect(api.getMatch("MISSING")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("spectator reconnect tickets", () => {
  function spectator(refreshTicket: () => Promise<string>) {
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();
    const client = new RelayClient({
      relayUrl: "ws://relay/ws",
      matchId: "m1",
      token: "stale",
      role: "spectator",
      simVersion: 5,
      contentVersion: 1,
      refreshTicket,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sessionStorage: null,
    });
    client.connect();
    sockets[0]?.emitOpen();
    sockets[0]?.emitJson(WELCOME_MSG);
    sockets[0]?.emitClose();
    return { client, sockets, timers };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const helloToken = (socket: FakeSocket) => (JSON.parse(socket.sent[0] as string) as HelloMessage).token;

  it("fetches a fresh ticket before each reconnect", async () => {
    let issued = 0;
    const { sockets, timers } = spectator(async () => `fresh-${++issued}`);
    for (let i = 1; i <= 2; i++) {
      timers.runNext();
      await settle();
      expect(sockets).toHaveLength(i + 1);
      sockets[i]?.emitOpen();
      expect(helloToken(sockets[i] as FakeSocket)).toBe(`fresh-${i}`);
      sockets[i]?.emitClose();
    }
  });

  it("retries a failed refresh, then lets the relay decide", async () => {
    const { sockets, timers } = spectator(async () => {
      throw new Error("api down");
    });
    for (let i = 0; i < 20 && sockets.length === 1; i++) {
      timers.runNext();
      await settle();
      if (i === 0) expect(sockets).toHaveLength(1);
    }
    expect(sockets).toHaveLength(2);
    sockets[1]?.emitOpen();
    expect(helloToken(sockets[1] as FakeSocket)).toBe("stale");
  });

  it("asks from its own next turn", async () => {
    const { sockets, timers } = spectator(async () => "fresh");
    timers.runNext();
    await settle();
    const ws = sockets[1] as FakeSocket;
    ws.emitOpen();
    ws.emitJson(WELCOME_MSG);
    ws.emitJson({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 1 });
    ws.emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    ws.emitClose();
    timers.runNext();
    await settle();
    expect(sockets[2]?.url).toBe("ws://relay/ws?match=m1&from=1");
  });

  it("does not reconnect when closed during the refresh", async () => {
    const { client, sockets, timers } = spectator(async () => "fresh");
    timers.runNext();
    client.close();
    await settle();
    expect(sockets).toHaveLength(1);
  });
});

describe("RelayClient helloAfter", () => {
  it("opens the socket at once and holds hello until the game is loaded", async () => {
    const sent: string[] = [];
    const socket = {
      binaryType: "",
      readyState: 1,
      onopen: null as ((e: unknown) => void) | null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (data: unknown) => sent.push(data as string),
      close: () => {},
    };
    let loaded: (value: unknown) => void = () => {};
    const relay = new RelayClient({
      relayUrl: "ws://relay/ws",
      matchId: "m1",
      simVersion: 1,
      contentVersion: 1,
      sessionStorage: null,
      createSocket: () => socket,
      helloAfter: new Promise((resolve) => {
        loaded = resolve;
      }),
    });
    relay.connect();
    socket.onopen?.({});
    await Promise.resolve();
    expect(sent).toEqual([]);
    loaded(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent.map((s) => JSON.parse(s).type)).toEqual(["hello"]);
  });
});

describe("RelayClient retries a first join (ADR-0037 §2)", () => {
  function joining(opts: Partial<RelayClientOptions> = {}) {
    const clock = createClock();
    const started = clock.now();
    const sockets: FakeSocket[] = [];
    /** When each socket was opened, from `connect()`. */
    const openedAt: number[] = [];
    const states: string[] = [];
    const rejects: string[] = [];
    const turns: number[] = [];
    let failures = 0;
    const storage = createMemoryStorage();
    const client = new RelayClient({
      relayUrl: "ws://relay/ws",
      matchId: "m1",
      token: "tok",
      simVersion: 5,
      contentVersion: 1,
      // Far from 0, like a real clock: an unset time must not pass for a recent one.
      now: () => clock.now() + 1e12,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      random: () => 0.5,
      sessionStorage: storage,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        openedAt.push(clock.now() - started);
        return s;
      },
      onStateChange: (s) => states.push(s),
      onReject: (_msg, friendly) => rejects.push(friendly),
      onTurn: (t) => turns.push(t.tick),
      onGaveUp: () => failures++,
      ...opts,
    });
    client.connect();
    const socket = () => sockets[sockets.length - 1] as FakeSocket;
    /** Advances until the next socket is opened. */
    const untilNextSocket = () => {
      const count = sockets.length;
      for (let ms = 0; sockets.length === count && ms < 10_000; ms += 50) clock.advance(50);
      expect(sockets).toHaveLength(count + 1);
    };
    const welcome = () => {
      socket().emitOpen();
      socket().emitJson(WELCOME_MSG);
    };
    return {
      client,
      clock,
      sockets,
      socket,
      openedAt,
      states,
      rejects,
      turns,
      storage,
      failures: () => failures,
      untilNextSocket,
      welcome,
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const hello = (socket: FakeSocket) => JSON.parse(socket.sent[0] as string) as HelloMessage;
  const types = (socket: FakeSocket) =>
    socket.sent.map((f) => (typeof f === "string" ? JSON.parse(f).type : decodeMessage(f as Uint8Array).type));
  /** Everything the sim and the player may have to say. */
  const sayAll = (client: RelayClient) => [
    client.sendHash(0, 7),
    client.sendHash(50, 8),
    client.submit(9, [MOVE_CMD]),
    client.sendHeartbeat(),
    client.sendCaughtUp(50, 8),
    client.sendMatchResult({ tick: 50, winnerTeam: 0, reason: "elimination", hash: 8 }),
    client.sendQuickPing("attack", 1, 2),
    client.sendSnapshotRejected(50, 8),
  ];

  it("sends the same hello after a close before open, during helloAfter and after hello", async () => {
    let loaded: (v: unknown) => void = () => {};
    const helloAfter = new Promise((resolve) => {
      loaded = resolve;
    });
    const t = joining({ helloAfter });
    t.socket().emitClose();
    expect(t.states).toEqual(["connecting", "reconnecting"]);
    t.untilNextSocket();
    t.socket().emitOpen();
    t.socket().emitClose();
    t.untilNextSocket();
    t.socket().emitOpen();
    loaded(null);
    await settle();
    t.socket().emitClose();
    t.untilNextSocket();
    t.socket().emitOpen();
    await settle();

    const [, waiting, third, fourth] = t.sockets as [FakeSocket, FakeSocket, FakeSocket, FakeSocket];
    expect(waiting.sent).toEqual([]);
    expect(fourth.sent).toEqual(third.sent);
    expect(hello(fourth)).toMatchObject({ type: "hello", token: "tok" });
    expect(hello(fourth)).not.toHaveProperty("resume");
    expect(hello(fourth)).not.toHaveProperty("resumeToken");
    // Only the path differs between attempts (ADR-0039 §1).
    expect(t.sockets.map((s) => s.url.replace(/\/ws\/\d+/, "/ws/n"))).toEqual(
      ["ws", "ws/n", "ws", "ws/n"].map((path) => `ws://relay/${path}?match=m1`),
    );
    expect(t.client.resuming).toBe(false);
    expect(t.client.state).toBe("reconnecting");
  });

  it("drops hung attempts after 5, 10 and 15 s, and gives up 60 s after connect()", () => {
    const t = joining();
    t.clock.advance(59_999);
    expect(t.openedAt).toEqual([0, 5700, 16_700, 33_700, 53_200]);
    expect(t.sockets.map((s) => s.closeCalls.length)).toEqual([1, 1, 1, 1, 0]);
    expect(t.states).not.toContain("closed");
    t.clock.advance(1);
    // The last attempt is cut off at 60 s too.
    expect(t.socket().closeCalls).toHaveLength(1);
    expect(t.client.state).toBe("closed");
    t.clock.advance(120_000);
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(5);
    expect(t.states.filter((s) => s === "closed")).toHaveLength(1);
    expect(t.failures()).toBe(0);
  });

  it("starts no attempt after 60 s", () => {
    const t = joining();
    for (let ms = 0; ms < 120_000; ms += 50) {
      if (t.socket().readyState === 0) t.socket().emitClose();
      t.clock.advance(50);
    }
    expect(t.openedAt.length).toBeGreaterThan(10);
    expect(Math.max(...t.openedAt)).toBeLessThan(60_000);
    expect(t.states.filter((s) => s === "closed")).toHaveLength(1);
    expect(t.client.state).toBe("closed");
  });

  it.each([
    "protocol_mismatch",
    "sim_mismatch",
    "content_mismatch",
    "match_full",
    "bad_token",
    "match_not_found",
    "setup_mismatch",
    "slot_claimed",
    "match_ended",
    "server_draining",
  ])("stops at once on %s", (reason) => {
    const t = joining();
    saveActiveMatch(
      {
        matchId: "m1",
        relayUrl: "ws://relay/ws",
        token: "tok",
        playerId: -1,
        simVersion: 5,
        contentVersion: 1,
        resumeToken: "",
      },
      t.storage,
    );
    t.socket().emitOpen();
    t.socket().emitJson({ type: "reject", reason });
    t.socket().emitClose();
    t.clock.advance(120_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.client.state).toBe("rejected");
    expect(t.rejects).toEqual([rejectReasonMessage(reason)]);
    // A draining relay has no such room, but the ticket may serve a reload.
    expect(loadActiveMatch(t.storage) !== null).toBe(reason === "server_draining");
  });

  it("says it could not join in time for a bad_token after a retry", () => {
    const t = joining();
    t.socket().emitClose();
    t.untilNextSocket();
    t.socket().emitOpen();
    t.socket().emitJson({ type: "reject", reason: "bad_token" });
    expect(t.rejects).toEqual(["Could not join in time."]);
    expect(t.client.state).toBe("rejected");
  });

  it("stores the token before its first send, a PING, and then resumes after a drop", () => {
    const t = joining();
    t.socket().emitOpen();
    const ws = t.socket();
    const storedAtSend: (string | undefined)[] = [];
    const send = ws.send.bind(ws);
    ws.send = (data) => {
      storedAtSend.push(loadActiveMatch(t.storage)?.resumeToken);
      send(data);
    };
    ws.emitJson({ ...WELCOME_MSG, resumeToken: "5ec4e7".padEnd(32, "0") });
    expect(storedAtSend).toEqual(["5ec4e7".padEnd(32, "0")]);
    expect(types(ws)).toEqual(["hello", MsgType.Ping]);
    ws.emitClose();
    t.untilNextSocket();
    t.socket().emitOpen();
    expect(hello(t.socket())).toMatchObject({ resume: true, resumeToken: "5ec4e7".padEnd(32, "0"), playerId: 1 });
  });

  it.each([
    ["a first join", false],
    ["a resume", true],
  ])("sends nothing but hello until welcome on %s", (_name, resume) => {
    const t = joining(resume ? { resume: true, resumeToken: "old", playerId: 1 } : {});
    expect(sayAll(t.client)).not.toContain(true);
    t.socket().emitOpen();
    expect(sayAll(t.client)).not.toContain(true);
    // Nor in answer to the relay.
    t.socket().emitBinary(encodeMessage({ type: MsgType.Ping, nonce: 3 }));
    expect(types(t.socket())).toEqual(["hello"]);
    t.socket().emitJson(WELCOME_MSG);
    // The tick-0 hash and the result are repeated.
    expect(types(t.socket())).toEqual(["hello", MsgType.Ping, MsgType.Hash, "matchResult"]);
    expect(sayAll(t.client)).not.toContain(false);
    // A new socket is silent again.
    t.socket().emitClose();
    t.untilNextSocket();
    t.socket().emitOpen();
    expect(sayAll(t.client)).not.toContain(true);
    expect(types(t.socket())).toEqual(["hello"]);
  });

  it("takes turn 0 after a retried first join without a failure", () => {
    const t = joining();
    t.socket().emitClose();
    t.untilNextSocket();
    t.welcome();
    t.socket().emitBinary(encodeMessage({ type: MsgType.Turn, tick: 0, commands: [] }));
    expect(t.turns).toEqual([0]);
    expect(t.sockets).toHaveLength(2);
    expect(t.client.state).toBe("connected");
    expect(t.client.reconnectAttempts).toBe(0);
    // The join's time limit ended with the welcome.
    for (let i = 0; i < 70; i++) {
      t.socket().emitBinary(encodeMessage({ type: MsgType.Ping, nonce: i }));
      t.clock.advance(1000);
    }
    expect(t.client.state).toBe("connected");
  });

  it("retries at once when the browser is online again, also in place of the first attempt", () => {
    const t = joining();
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0]?.closeCalls).toHaveLength(1);
    expect(t.client.state).toBe("reconnecting");
    t.socket().emitClose();
    t.client.networkBackOnline();
    expect(t.sockets).toHaveLength(3);
    t.socket().emitOpen();
    expect(hello(t.socket())).not.toHaveProperty("resume");
  });

  it("keeps the short delays after the browser is online again", () => {
    const t = joining();
    t.client.networkBackOnline();
    t.socket().emitClose();
    t.clock.advance(1000);
    expect(t.sockets).toHaveLength(3);
  });

  it("cancels a pending retry on close()", () => {
    const t = joining();
    t.socket().emitClose();
    t.client.close();
    t.clock.advance(120_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.states).toEqual(["connecting", "reconnecting", "closed"]);
  });

  it("puts the retry text and the way back up at the first retry", () => {
    const appended: unknown[] = [];
    const link = { href: "", textContent: "", style: { color: "" } };
    const boot = {
      textContent: "connecting",
      append: (...nodes: unknown[]) => appended.push(...nodes),
      ownerDocument: { createElement: () => link },
    } as unknown as BootElement;
    const t = joining({
      onStateChange: (state) => {
        const text = joinStateText(state);
        if (text !== null) showBootText(boot, text, "http://game/?match=m1&relay=ws%3A%2F%2Fr&api=a");
      },
    });
    expect(boot.textContent).toBe("connecting");
    t.socket().emitClose();
    expect(boot.textContent).toBe("Could not reach the match server yet. Trying again…");
    expect(appended).toEqual(["\n", link]);
    expect(link).toMatchObject({ href: "http://game/?api=a", textContent: "Back to the game" });
  });

  it("fetches a fresh ticket for each of a spectator's retries, for 60 s", async () => {
    let issued = 0;
    const t = joining({ role: "spectator", refreshTicket: async () => `fresh-${++issued}` });
    const tokens: string[] = [];
    for (let ms = 0; ms < 90_000; ms += 50) {
      const ws = t.socket();
      if (ws.readyState === 0) {
        ws.emitOpen();
        tokens.push(hello(ws).token);
        ws.emitClose();
      }
      t.clock.advance(50);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(tokens.length).toBeGreaterThan(5);
    expect(tokens).toEqual(["tok", ...tokens.slice(1).map((_, i) => `fresh-${i + 1}`)]);
    expect(Math.max(...t.openedAt)).toBeLessThan(60_000);
    expect(t.client.state).toBe("closed");
  });
});
