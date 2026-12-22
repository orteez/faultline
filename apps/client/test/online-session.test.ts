/** RelayClient + OnlineSession + a real SimHost behind SimClient, driven by a scripted relay. */
import { CONTENT_VERSION } from "@faultline/content";
import {
  encodeMessage,
  type MatchDescriptor,
  MsgType,
  PROTOCOL_VERSION,
  type WelcomeMessage,
} from "@faultline/protocol";
import { type FromWorker, SIM_VERSION, Sim, serializeSimState, type ToWorker } from "@faultline/sim";
import { SimHost } from "@faultline/sim/worker";
import { describe, expect, it } from "vitest";
import { bytesToBase64, type DesyncReport, loadActiveMatch, RelayClient } from "../src/net/index.ts";
import { OnlineSession } from "../src/net/online-session.ts";
import { SimClient } from "../src/sim-client.ts";
import { matchConfig, proposeDescriptor } from "../src/sim-config.ts";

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
  private readonly host = new SimHost({
    now: () => 0,
    wake: (fn) => this.pending.push(fn),
    cancel: () => {},
    post: (msg) => this.onmessage?.({ data: msg } as MessageEvent<FromWorker>),
  });
  postMessage(msg: ToWorker): void {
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
    createSocket: () => socket,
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
    hello: () => JSON.parse(sent[0] as string),
    control: () => sent.slice(1).flatMap((f) => (typeof f === "string" ? [JSON.parse(f)] : [])),
    hashes: () =>
      sent.flatMap((f) => {
        if (typeof f === "string" || f[0] !== MsgType.Hash) return [];
        const view = new DataView(f.buffer, f.byteOffset);
        return [{ tick: view.getUint32(1, true), hash: view.getUint32(5, true) }];
      }),
    turns(from: number, to: number) {
      for (let tick = from; tick < to; tick++) {
        socket.onmessage?.({ data: encodeMessage({ type: MsgType.Turn, tick, commands: [] }) });
      }
      worker.drain();
    },
  };
}

describe("OnlineSession", () => {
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
    t.turns(0, 120);
    const sim = t.attach();
    expect(t.control()).toEqual([{ type: "caughtUp", tick: 100, hash: reference(100).stateHash() }]);
    expect(sim.lastHashTick).toBe(100);
  });

  it("reports a snapshot that fails verification, then accepts the retry", () => {
    const t = setup({ resume: true });
    t.json(welcome(TOKEN_B));
    t.attach();
    const at100 = reference(100);
    const data = bytesToBase64(serializeSimState(at100));
    const bad = (at100.stateHash() ^ 1) >>> 0;
    t.json({ type: "resumeState", tick: 100, hash: bad, data, currentTurn: 110 });
    expect(t.control()).toEqual([{ type: "snapshotRejected", tick: 100, hash: bad }]);
    t.json({ type: "resumeState", tick: 100, hash: at100.stateHash(), data, currentTurn: 110 });
    t.turns(100, 110);
    expect(t.control().at(-1)).toEqual({ type: "caughtUp", tick: 100, hash: at100.stateHash() });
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

  it("uploads a snapshot for the requested checkpoint, and forgets the session when the match ends", () => {
    const t = setup();
    t.json(welcome(TOKEN_A));
    t.json({ type: "snapshotRequest", tick: 50 });
    t.attach();
    t.turns(0, 70);
    expect(t.control()).toMatchObject([{ type: "snapshotUpload", tick: 50, hash: reference(50).stateHash() }]);
    t.json({ type: "matchEnd", reason: "result", winnerTeam: 1, tick: 70 });
    expect(t.session.matchEnd?.winnerTeam).toBe(1);
    expect(loadActiveMatch(t.storage)).toBeNull();
  });

  it("keeps a spectator silent and waiting for resumeState", () => {
    const t = setup({ role: "spectator" });
    expect(t.hello().descriptor).toBeUndefined();
    t.json({ ...welcome(""), playerId: 0xfe });
    const sim = t.attach();
    t.turns(0, 60);
    expect(sim.lastHashTick).toBe(0); // the turns wait for resumeState
    t.json({ type: "resumeState", tick: 0, hash: 0, data: null, currentTurn: 60 });
    expect(sim.lastHashTick).toBe(50);
    expect(t.hashes()).toEqual([]);
    expect(t.control()).toEqual([]);
  });
});
