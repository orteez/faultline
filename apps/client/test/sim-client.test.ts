import { type FromWorker, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, TICK_MS, type ToWorker } from "@faultline/sim";
import { type HostEnv, SimHost } from "@faultline/sim/worker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SimClient, TURN_BATCH } from "../src/sim-client.ts";

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

class InProcessWorker {
  onmessage: ((ev: MessageEvent<FromWorker>) => void) | null = null;
  terminated = false;
  releasedBuffers: ArrayBuffer[] = [];
  private timers: Timer[] = [];
  private seq = 0;
  private t = 0;
  readonly host: SimHost;

  constructor() {
    const env: HostEnv = {
      now: () => this.t,
      wake: (fn, ms) => {
        const id = ++this.seq;
        this.timers.push({ id, at: this.t + ms, fn });
        return id;
      },
      cancel: (handle) => {
        this.timers = this.timers.filter((x) => x.id !== handle);
      },
      post: (msg, transfer) => {
        let delivered = msg;
        // Simulate real structured-clone transfer detachment on ArrayBuffer transfers.
        if (msg.type === "snapshot" && msg.buffer && transfer?.includes(msg.buffer)) {
          const cloned = msg.buffer.slice(0);
          delivered = { ...msg, buffer: cloned };
        }
        this.onmessage?.({ data: delivered } as MessageEvent<FromWorker>);
      },
    };
    this.host = new SimHost(env);
  }

  postMessage(msg: ToWorker, _transfer?: Transferable[]): void {
    if (msg.type === "release") {
      this.releasedBuffers.push(msg.buffer);
      // Verify the client never released a buffer that is still empty/invalid.
      expect(msg.buffer.byteLength).toBeGreaterThan(0);
    }
    this.host.handle(msg);
  }

  terminate(): void {
    this.terminated = true;
    this.timers.length = 0;
  }

  runUntil(untilMs: number): void {
    for (let guard = 0; guard < 100_000; guard++) {
      let next: Timer | undefined;
      for (const x of this.timers) {
        if (x.at <= untilMs && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
      }
      if (!next) break;
      const due = next;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = Math.max(this.t, untilMs);
  }
}

function snapWords(view: Int32Array): number[] {
  return Array.from(view.subarray(0, SNAPSHOT_HEADER + view[1] * SNAPSHOT_STRIDE));
}

describe("SimClient render bridge (FL-024)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("produces identical snapshots and checkpoint hashes across SAB and transfer transports", () => {
    const run = (isolated: boolean) => {
      vi.stubGlobal("crossOriginIsolated", isolated);
      const fake = new InProcessWorker();
      const seenTicks: number[] = [];
      const seenSnapshots: { tick: number; words: number[] }[] = [];
      const bridgeMs: number[] = [];
      const client = new SimClient({ seed: 77 }, 0, {
        worker: fake as unknown as Worker,
        forceTransfer: !isolated,
      });
      const origOnMessage = fake.onmessage;
      fake.onmessage = (ev) => {
        origOnMessage?.(ev);
        if (ev.data.type === "snapshot") {
          seenTicks.push(client.cur[0]);
          seenSnapshots.push({ tick: client.cur[0], words: snapWords(client.cur) });
          bridgeMs.push(client.lastBridgeMs);
          // Both `prev` and `cur` must remain readable (never detached).
          expect(client.prev.byteLength).toBeGreaterThan(0);
          expect(client.cur.byteLength).toBeGreaterThan(0);
          expect(client.cur.buffer).not.toBe(client.prev.buffer);
        }
      };

      fake.runUntil(110 * TICK_MS);
      bridgeMs.sort((a, b) => a - b);
      const p95BridgeMs = bridgeMs[Math.floor(bridgeMs.length * 0.95)] ?? 0;
      const result = {
        transport: client.transport,
        seenTicks,
        seenSnapshots,
        hashes: Array.from(client.hashes.entries()),
        lastHashTick: client.lastHashTick,
        lastHash: client.lastHash,
        p95BridgeMs,
        bridgeSamples: client.bridgeSamples,
        releasedCount: fake.releasedBuffers.length,
        pollWhenClean: client.pollShared(),
      };
      client.dispose();
      expect(fake.terminated).toBe(true);
      return result;
    };

    const sab = run(true);
    const xfer = run(false);

    expect(sab.transport).toBe("SharedArrayBuffer");
    expect(xfer.transport).toBe("transfer");
    expect(sab.bridgeSamples).toBeGreaterThan(50);
    expect(xfer.bridgeSamples).toBeGreaterThan(50);
    expect(sab.p95BridgeMs).toBeLessThan(2);
    expect(xfer.p95BridgeMs).toBeLessThan(2);
    expect(sab.pollWhenClean).toBe(false);
    // Transfer path holds prev + cur and releases every older buffer back to the worker.
    expect(xfer.releasedCount).toBe(xfer.bridgeSamples - 2);
    expect(sab.hashes).toEqual(xfer.hashes);
    expect(sab.hashes.map(([tick]) => tick)).toEqual([50, 100]);
    expect(sab.lastHashTick).toBe(100);
    expect(sab.lastHash).toBe(xfer.lastHash);
    expect(sab.seenSnapshots).toEqual(xfer.seenSnapshots);
  });

  it("pollShared claims newly published SAB snapshots directly without postMessage", () => {
    vi.stubGlobal("crossOriginIsolated", true);
    const fake = new InProcessWorker();
    let suppressSnapshotMsgs = false;
    const client = new SimClient({ seed: 91 }, 0, {
      worker: fake as unknown as Worker,
    });
    const orig = fake.onmessage;
    fake.onmessage = (ev) => {
      if (suppressSnapshotMsgs && ev.data.type === "snapshot") return;
      orig?.(ev);
    };

    fake.runUntil(2 * TICK_MS);
    expect(client.cur[0]).toBeGreaterThanOrEqual(2);
    const tickBefore = client.cur[0];

    suppressSnapshotMsgs = true;
    fake.runUntil(5 * TICK_MS);
    expect(client.cur[0]).toBe(tickBefore);
    expect(client.pollShared()).toBe(true);
    expect(client.cur[0]).toBeGreaterThan(tickBefore);
    expect(client.pollShared()).toBe(false);
    client.dispose();
  });
});

describe("SimClient turn batching", () => {
  function recording() {
    const posted: ToWorker[] = [];
    const worker = { postMessage: (msg: ToWorker) => posted.push(msg), terminate() {}, onmessage: null };
    const client = new SimClient({} as never, 0, { mode: "lockstep", worker: worker as unknown as Worker });
    posted.length = 0;
    return { client, posted };
  }
  /** Every turn tick in the order the worker would receive it, with the other messages in between. */
  const order = (posted: ToWorker[]): (number | string)[] =>
    posted.flatMap<number | string>((m) =>
      m.type === "turns" ? m.turns.map((t) => t.tick) : m.type === "turn" ? [m.tick] : [m.type],
    );
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it("batches a resume's history, without reordering or holding back its last turn", () => {
    const { client, posted } = recording();
    client.rebuild(TURN_BATCH + 10);
    for (const tick of range(0, TURN_BATCH + 9)) client.turn(tick, []);
    expect(posted.map((m) => m.type)).toEqual(["restoreState", "turns"]);
    client.turn(TURN_BATCH + 9, []);
    // From the target on, each turn goes at once: it is live.
    client.turn(TURN_BATCH + 10, []);
    expect(posted.map((m) => m.type)).toEqual(["restoreState", "turns", "turns", "turn"]);
    expect(order(posted)).toEqual(["restoreState", ...range(0, TURN_BATCH + 11)]);
  });

  it("sends waiting turns before anything else", () => {
    const { client, posted } = recording();
    client.rebuild(1000);
    client.turn(0, []);
    client.turn(1, []);
    client.botHost(2, "easy");
    client.turn(2, []);
    client.rebuild(1200);
    expect(order(posted)).toEqual(["restoreState", 0, 1, "botHost", 2, "restoreState"]);
  });
});

describe("SimClient worker errors (ADR-0036 §3)", () => {
  const setup = () => {
    const worker = {
      onmessage: null as ((ev: { data: FromWorker }) => void) | null,
      onerror: null as ((ev: { message: string }) => void) | null,
      postMessage: () => {},
      terminate: () => {},
    };
    const sim = new SimClient({ seed: 1, players: [] } as never, 0, {
      mode: "lockstep",
      worker: worker as unknown as Worker,
    });
    const seen: [string, boolean][] = [];
    sim.onError = (message, fatal) => seen.push([message, fatal]);
    const post = (data: object) => worker.onmessage?.({ data: data as FromWorker });
    return { sim, worker, seen, post };
  };

  it("is fatal for an uncaught error, and for an error between a rebuild and its restored", () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.post({ type: "error", message: "export failed" });
    t.sim.rebuild(0);
    t.post({ type: "error", message: "restore failed" });
    t.sim.rebuild(0);
    t.post({ type: "restored", tick: 0, hash: 0, fastForwardTicks: 0 });
    t.post({ type: "error", message: "export failed" });
    t.worker.onerror?.({ message: "step threw" });
    expect(t.seen).toEqual([
      ["export failed", false],
      ["restore failed", true],
      ["export failed", false],
      ["step threw", true],
    ]);
  });
});

describe("SimClient menu holds", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pauses while a menu is open and goes back to what was there before", () => {
    const fake = new InProcessWorker();
    const client = new SimClient({ seed: 1 }, 0, { worker: fake as unknown as Worker, forceTransfer: true });
    let now = 0;
    const advance = (ticks: number): number => {
      const before = client.cur[0] ?? 0;
      now += ticks * TICK_MS;
      fake.runUntil(now);
      return (client.cur[0] ?? 0) - before;
    };
    expect(advance(20)).toBeGreaterThan(0);

    client.setHold("setup", true);
    expect(advance(20)).toBe(0);
    // Two menus: the clock waits for the last one.
    client.setHold("settings", true);
    client.setHold("setup", false);
    expect(advance(20)).toBe(0);
    // Play (the start card) does not run the match behind a menu.
    client.setRunning(true);
    expect(advance(20)).toBe(0);
    client.setHold("settings", false);
    expect(advance(20)).toBeGreaterThan(0);

    // A match that was paused stays paused.
    client.setRunning(false);
    client.setHold("setup", true);
    client.setHold("setup", false);
    expect(advance(20)).toBe(0);
    client.dispose();
  });
});
