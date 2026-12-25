/** RelayClient + OnlineSession + a real SimHost behind SimClient, driven by a scripted relay. */
import { CONTENT_VERSION } from "@faultline/content";
import {
  type Command,
  CommandKind,
  encodeMessage,
  type MatchDescriptor,
  MsgType,
  PlayerControlMode,
  PROTOCOL_VERSION,
  SYSTEM_PLAYER,
  type WelcomeMessage,
} from "@faultline/protocol";
import { type FromWorker, SIM_VERSION, Sim, serializeSimState, type ToWorker } from "@faultline/sim";
import { SimHost } from "@faultline/sim/worker";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64, type DesyncReport, loadActiveMatch, RelayClient } from "../src/net/index.ts";
import { OnlineSession } from "../src/net/online-session.ts";
import { SimClient } from "../src/sim-client.ts";
import { matchConfig, proposeDescriptor } from "../src/sim-config.ts";

// Watches the worker's snapshot decoder, which online play must never reach (ADR-0034).
const decoded = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../../packages/sim/src/state-snapshot.ts", async (original) => {
  const real = await original<typeof import("../../../packages/sim/src/state-snapshot.ts")>();
  return {
    ...real,
    deserializeSimState: (...args: Parameters<typeof real.deserializeSimState>) => {
      decoded.calls++;
      return real.deserializeSimState(...args);
    },
  };
});

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

const DESCRIPTOR: MatchDescriptor = proposeDescriptor({
  matchId: "m1",
  seed: 11,
  map: { id: "procedural", hash: 0 },
  slots: [
    { leader: "terra", team: 0 },
    { leader: "mara", team: 1 },
  ],
  disasters: "off",
});
const CONFIG = matchConfig(DESCRIPTOR, null);

function welcome(resumeToken: string): WelcomeMessage {
  return {
    type: "welcome",
    playerId: 0,
    descriptor: DESCRIPTOR,
    resumeToken,
    tickHz: 20,
    inputDelayTicks: 3,
    hashIntervalTicks: 50,
    startTick: 0,
  };
}

function reference(ticks: number): Sim {
  const sim = new Sim(CONFIG);
  while (sim.tick < ticks) sim.step([]);
  return sim;
}

class InProcessWorker {
  onmessage: ((ev: MessageEvent<FromWorker>) => void) | null = null;
  private pending: (() => void)[] = [];
  readonly received: ToWorker[] = [];
  readonly posted: FromWorker[] = [];
  private readonly host = new SimHost({
    now: () => 0,
    wake: (fn) => this.pending.push(fn),
    cancel: () => {},
    post: (msg) => {
      this.posted.push(msg);
      this.onmessage?.({ data: msg } as MessageEvent<FromWorker>);
    },
  });
  get tick(): number {
    return this.host.sim?.tick ?? -1;
  }
  postMessage(msg: ToWorker): void {
    this.received.push(msg);
    this.host.handle(msg);
  }
  terminate(): void {}
  drain(): void {
    for (let guard = 0; guard < 10_000 && this.pending.length > 0; guard++) {
      const due = this.pending;
      this.pending = [];
      for (const fn of due) fn();
    }
  }
}

function setup(opts: { resume?: boolean; role?: "player" | "spectator" } = {}) {
  const sent: (string | Uint8Array)[] = [];
  const urls: string[] = [];
  const retries: (() => void)[] = [];
  const socket = {
    binaryType: "",
    readyState: 1,
    onopen: null as ((e: unknown) => void) | null,
    onmessage: null as ((e: { data: unknown }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null,
    send: (data: string | Uint8Array | ArrayBuffer) => sent.push(data as string | Uint8Array),
    close: () => {},
  };
  const stored = new Map<string, string>();
  const storage = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  };
  const session = new OnlineSession();
  const relay = new RelayClient({
    relayUrl: "ws://relay/ws",
    matchId: "m1",
    token: "ticket-1",
    simVersion: SIM_VERSION,
    contentVersion: CONTENT_VERSION,
    descriptor: DESCRIPTOR,
    resume: opts.resume,
    resumeToken: opts.resume ? TOKEN_A : undefined,
    role: opts.role,
    sessionStorage: storage,
    createSocket: (url) => {
      urls.push(url);
      return socket;
    },
    setTimer: (fn) => retries.push(fn),
    ...session.handlers(),
  });
  relay.connect();
  socket.onopen?.({});

  const worker = new InProcessWorker();
  const reports: DesyncReport[] = [];
  const attach = () => {
    const sim = new SimClient(CONFIG, 0, {
      mode: "lockstep",
      worker: worker as unknown as Worker,
      forceTransfer: true,
    });
    session.attach(sim, relay, {
      localPlayer: 0,
      isSpectator: opts.role === "spectator",
      matchId: "m1",
      simVersion: SIM_VERSION,
      contentVersion: CONTENT_VERSION,
      seed: DESCRIPTOR.seed,
      api: {
        submitDesync: async (report) => {
          reports.push(report as DesyncReport);
          return {};
        },
      },
    });
    worker.drain();
    return sim;
  };

  const json = (msg: unknown) => {
    socket.onmessage?.({ data: JSON.stringify(msg) });
    worker.drain();
  };
  return {
    session,
    relay,
    storage,
    reports,
    attach,
    json,
    worker,
    hello: () => JSON.parse(sent[0] as string),
    control: () => sent.slice(1).flatMap((f) => (typeof f === "string" ? [JSON.parse(f)] : [])),
    hashes: () =>
      sent.flatMap((f) => {
        if (typeof f === "string" || f[0] !== MsgType.Hash) return [];
        const view = new DataView(f.buffer, f.byteOffset);
        return [{ tick: view.getUint32(1, true), hash: view.getUint32(5, true) }];
      }),
    sent,
    urls,
    /** The turn arrives, and the worker does not get to run it yet. */
    deliver(tick: number) {
      socket.onmessage?.({ data: encodeMessage({ type: MsgType.Turn, tick, commands: [] }) });
    },
    /** Drops the socket and lets the retry open the next one, up to its `welcome`. */
    reconnect() {
      socket.onclose?.();
      retries.pop()?.();
      sent.length = 0;
      socket.onopen?.({});
      json(welcome(TOKEN_B));
    },
    turns(from: number, to: number, commands: Record<number, Command[]> = {}) {
      for (let tick = from; tick < to; tick++) {
        const turn = { type: MsgType.Turn, tick, commands: commands[tick] ?? [] } as const;
        socket.onmessage?.({ data: encodeMessage(turn) });
      }
      worker.drain();
    },
  };
}

describe("OnlineSession", () => {
  it("remembers who the relay says is silent (ADR-0038)", () => {
    let now = 0;
    const session = new OnlineSession({ now: () => now });
    session.handlers().onPlayerQuiet?.({ type: "playerQuiet", slot: 1, takeoverInMs: 6000 });
    expect(session.quiet.shown(undefined, 0)).toEqual([{ slot: 1, takeoverInMs: 6000 }]);
    now = 2000;
    expect(session.quiet.shown(undefined, 0)).toEqual([]);
  });

  beforeEach(() => {
    decoded.calls = 0;
  });

  it("offers its descriptor on a first join, sends the tick-0 hash and keeps the session out of the URL", () => {
    const t = setup();
    expect(t.hello()).toMatchObject({ protocolVersion: PROTOCOL_VERSION, descriptor: DESCRIPTOR, token: "ticket-1" });
    expect(t.hello().resume).toBeUndefined();
    t.json(welcome(TOKEN_A));
    expect(loadActiveMatch(t.storage)).toMatchObject({ token: "ticket-1", resumeToken: TOKEN_A, playerId: 0 });
    t.attach();
    expect(t.hashes()).toEqual([{ tick: 0, hash: reference(0).stateHash() }]);
  });

  it("resumes with the token, catches up from a null snapshot and sends caughtUp", () => {
    const t = setup({ resume: true });
    expect(t.hello()).toMatchObject({ resume: true, resumeToken: TOKEN_A });
    expect(t.hello().descriptor).toBeUndefined();
    t.json(welcome(TOKEN_B));
    expect(loadActiveMatch(t.storage)?.resumeToken).toBe(TOKEN_B);
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 120 });
    expect(t.session.resumeTarget).toBe(120);
    t.turns(0, 120);
    const sim = t.attach();
    expect(t.control()).toEqual([{ type: "caughtUp", tick: 100, hash: reference(100).stateHash() }]);
    expect(sim.lastHashTick).toBe(100);
  });

  it.each(["player", "spectator"] as const)(
    "refuses state from the relay, also an unaltered valid snapshot, and never decodes it (%s)",
    (role) => {
      const t = setup(role === "player" ? { resume: true } : { role });
      t.json(welcome(role === "player" ? TOKEN_B : ""));
      t.attach();
      t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 30 });
      t.turns(0, 30);
      const rebuilds = () => t.worker.received.filter((m) => m.type === "restoreState");
      expect(rebuilds()).toEqual([{ type: "restoreState", snapshot: null, catchUpTick: 30 }]);

      // What a relay from before ADR-0034 sends, and what a malicious one could.
      const at100 = reference(100);
      const data = bytesToBase64(serializeSimState(at100));
      t.json({ type: "resumeState", tick: 100, hash: at100.stateHash(), data, currentTurn: 110 });
      expect(decoded.calls).toBe(0);
      expect(t.control().filter((m) => m.type === "snapshotRejected")).toEqual([
        { type: "snapshotRejected", tick: 100, hash: at100.stateHash() },
      ]);
      expect(rebuilds()).toHaveLength(1);
      expect(t.worker.tick).toBe(30);

      // Such a relay then falls back to tick 0, which is rebuilt as usual.
      t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 110 });
      t.turns(0, 110);
      expect(t.worker.tick).toBe(110);
      expect(rebuilds()).toHaveLength(2);
      expect(decoded.calls).toBe(0);
    },
  );

  // ADR-0034's long cases, too slow to reach in a browser: a rejoin at tick 24,500, a spectator at minute 21.
  it.each([
    ["player", 24_480],
    ["spectator", 25_200],
  ] as const)("rebuilds a long match in catch-up mode (%s, %i turns)", (role, turns) => {
    const t = setup(role === "player" ? { resume: true } : { role });
    t.json(role === "player" ? welcome(TOKEN_B) : { ...welcome(""), playerId: 0xfe });
    t.attach();
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: turns });
    t.worker.posted.length = 0;
    // Delivered in pieces that each leave the worker with nothing to run.
    for (let from = 0; from < turns; from += 80) t.turns(from, from + 80);
    // Catch-up ends 100 ticks short of the target; from there on the worker is loud again.
    const quiet = turns - 100;
    const states = t.worker.posted.flatMap((m) => (m.type === "matchState" ? [m] : []));
    expect(states.length).toBeGreaterThan(0);
    expect(states.filter((m) => m.tick < quiet && !m.catchingUp)).toEqual([]);
    const loud = t.worker.posted.filter((m) => (m.type === "events" || m.type === "stateSnapshot") && m.tick < quiet);
    expect(loud.map((m) => m.type)).toEqual([]);
    expect(t.worker.tick).toBe(turns);
    const ref = new Sim(CONFIG);
    const expected: { tick: number; hash: number }[] = [{ tick: 0, hash: ref.stateHash() }];
    while (ref.tick < turns) {
      ref.step([]);
      if (ref.tick % 50 === 0) expected.push({ tick: ref.tick, hash: ref.stateHash() });
    }
    // A spectator reports nothing and claims nothing.
    const checkpoint = turns - (turns % 50);
    const claim = { type: "caughtUp", tick: checkpoint, hash: expected.at(-1)?.hash };
    expect(t.hashes()).toEqual(role === "player" ? expected : []);
    expect(t.control()).toEqual(role === "player" ? [claim] : []);
  });

  it("keeps its sim across a drop, with the same hashes as a rebuild of the same turns", () => {
    const takeover: Command = {
      kind: CommandKind.PlayerControl,
      player: SYSTEM_PLAYER,
      slot: 0,
      mode: PlayerControlMode.Ai,
    };
    const t = setup();
    t.json(welcome(TOKEN_A));
    const sim = t.attach();
    t.turns(0, 260);
    // Turns still waiting in the worker count as received.
    t.deliver(260);
    t.deliver(261);
    expect(t.worker.tick).toBe(260);
    t.reconnect();
    expect(t.urls.at(-1)).toContain("&from=262");
    expect(t.hashes()).toEqual([]);
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 400 });
    t.turns(262, 400, { 300: [takeover] });
    expect(t.session.resumeTarget).toBe(400);
    expect(t.worker.received.filter((m) => m.type === "restoreState")).toEqual([]);
    expect(t.worker.tick).toBe(400);

    const rebuilt = new Sim(CONFIG);
    const expected = new Map([[0, rebuilt.stateHash()]]);
    while (rebuilt.tick < 400) {
      rebuilt.step(rebuilt.tick === 300 ? [takeover] : []);
      if (rebuilt.tick % 50 === 0) expected.set(rebuilt.tick, rebuilt.stateHash());
    }
    expect(new Map(sim.hashes)).toEqual(expected);
    // The last 200 ticks before `from` again, then the new checkpoints as usual.
    expect(t.hashes().map((h) => h.tick)).toEqual([100, 150, 200, 250, 300, 350, 400]);
    expect(t.hashes().every((h) => h.hash === expected.get(h.tick))).toBe(true);
  });

  it("forgets the replaced sim's hashes when it rebuilds", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    const sim = t.attach();
    t.turns(0, 120);
    expect([...sim.hashes.keys()]).toEqual([0, 50, 100]);
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 60 });
    expect([...sim.hashes.keys()]).toEqual([0]);
    t.turns(0, 60);
    expect([...sim.hashes.keys()]).toEqual([0, 50]);
  });

  it("hides the world from a rebuild until the sim is level, with progress that only grows", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    const sim = t.attach();
    t.turns(0, 60);
    expect(sim.catchUp.active).toBe(false);
    const seen: number[] = [];
    sim.catchUp.onChange = () => seen.push(sim.catchUp.progress);
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 600 });
    expect(sim.catchUp.active).toBe(true);
    for (let from = 0; from < 560; from += 80) t.turns(from, from + 80);
    expect(sim.catchUp.active).toBe(true);
    t.turns(560, 600);
    expect(sim.catchUp.active).toBe(false);
    expect(seen).toEqual(seen.slice().sort((a, b) => a - b));
    expect(seen.length).toBeGreaterThan(4);
    expect(seen.at(-1)).toBe(1);
    expect(sim.cur[0]).toBe(600);
  });

  it.each([0, 30])("uncovers the world after a rebuild too short for history mode (%i turns)", (turns) => {
    const t = setup({ resume: true });
    t.json(welcome(TOKEN_B));
    const sim = t.attach();
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: turns });
    expect(sim.catchUp.active).toBe(turns > 0);
    t.turns(0, turns);
    expect(sim.catchUp.active).toBe(false);
  });

  it("hides the world again when a second resume interrupts a rebuild", () => {
    const t = setup({ resume: true });
    t.json(welcome(TOKEN_B));
    const sim = t.attach();
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 600 });
    t.turns(0, 300);
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 700 });
    expect(sim.catchUp.active).toBe(true);
    expect(sim.catchUp.progress).toBe(0);
    t.turns(0, 700);
    expect(sim.catchUp.active).toBe(false);
  });

  it("hides the world while a tab that fell behind catches up", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    const sim = t.attach();
    const progress: number[] = [];
    sim.catchUp.onChange = () => progress.push(sim.catchUp.progress);
    for (let tick = 0; tick < 500; tick++) t.worker.postMessage({ type: "turn", tick, commands: [] });
    expect(sim.catchUp.active).toBe(false); // nothing has run yet
    t.worker.drain();
    expect(progress.length).toBeGreaterThan(1);
    expect(sim.catchUp.active).toBe(false);
    expect(sim.cur[0]).toBe(500);
  });

  it("uncovers a match that finished during the history it replayed", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    const sim = t.attach();
    // A config of its own: the match times out halfway through the history.
    t.worker.postMessage({
      type: "init",
      config: { ...CONFIG, maxTicks: 300 },
      mode: "lockstep",
      localPlayer: 0,
      inputDelayTicks: 3,
    });
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 600 });
    t.turns(0, 600);
    expect(sim.matchState?.outcome?.reason).toBe("timeout");
    expect(sim.catchUp.active).toBe(false);
  });

  it("uploads the desync report by itself and clears the banner once resynced", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    t.attach();
    t.turns(0, 60);
    const hashes = [1, 2].map((hash, playerId) => ({ playerId, hash }));
    t.json({ type: "desync", tick: 50, hashes });
    expect(t.session.desyncTick).toBe(50);
    expect(t.reports).toHaveLength(1);
    expect(t.reports[0]).toMatchObject({ matchId: "m1", tick: 50, seed: 11, stateTick: 60 });
    expect(t.reports[0]?.stateBase64).toBeTruthy();
    // Unprompted resync on the live connection.
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 60 });
    t.turns(0, 60);
    expect(t.session.desyncTick).toBeNull();
    expect(t.control().at(-1)).toMatchObject({ type: "caughtUp", tick: 50 });
  });

  it("reports but shows no banner when in the strict majority", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    t.attach();
    t.turns(0, 60);
    const hashes = [1, 1, 2].map((hash, playerId) => ({ playerId, hash }));
    t.json({ type: "desync", tick: 50, hashes });
    expect(t.session.desyncTick).toBeNull();
    expect(t.reports).toHaveLength(1);
  });

  it("ignores an older relay's snapshotRequest, and forgets the session when the match ends", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    t.json({ type: "snapshotRequest", tick: 50 });
    t.attach();
    t.turns(0, 70);
    expect(t.control()).toEqual([]);
    t.json({ type: "matchEnd", reason: "result", winnerTeam: 1, tick: 70 });
    expect(t.session.matchEnd?.winnerTeam).toBe(1);
    expect(loadActiveMatch(t.storage)).toBeNull();
  });

  it("keeps a spectator silent and waiting for resumeState", () => {
    const t = setup({ role: "spectator" });
    expect(t.hello().descriptor).toBeUndefined();
    t.json({ ...welcome(""), playerId: 0xfe });
    const sim = t.attach();
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 60 });
    expect(sim.lastHashTick).toBe(0);
    t.turns(0, 60);
    expect(sim.lastHashTick).toBe(50);
    expect(t.hashes()).toEqual([]);
    expect(t.control()).toEqual([]);
  });
});
