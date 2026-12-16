/**
 * Web Worker host for the simulation.
 *
 * NOTE: this file is the *host*, not the deterministic core. It is allowed to read
 * wall-clock time (to pace ticks and measure step cost) and is excluded from the
 * banned-API scan. It must never feed clock values into the Sim.
 */
import type { Command } from "@faultline/protocol";
import { CHUNK, CHUNK_CELLS, HASH_INTERVAL_TICKS, TICK_MS } from "./constants.ts";
import { Sim } from "./sim.ts";
import { initShared, publishShared, SNAPSHOT_BYTES, writeSnapshot } from "./snapshot.ts";
import type { FromWorker, TerrainPayload, ToWorker, WorkerMode } from "./worker-protocol.ts";

// Minimal, module-scoped declarations of the worker globals we use. The sim project
// deliberately has no DOM/WebWorker lib so the deterministic core can't touch them.
type Transferable = ArrayBuffer;
interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: ToWorker }) => void) | null;
}
declare const self: WorkerScope;
declare const performance: { now(): number };
declare function setTimeout(fn: () => void, ms: number): number;
declare function clearTimeout(id: number | undefined): void;

let sim: Sim | null = null;
let mode: WorkerMode = "local";
let inputDelay = 3;
let sab: SharedArrayBuffer | undefined;
let running = true;
const pool: ArrayBuffer[] = [];
const turns = new Map<number, Command[]>(); // lockstep: tick → commands (lookup only)
let nextTickAt = 0;
let timer: number | undefined;

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer);
}

function terrainPayload(s: Sim, chunks: number[]): TerrainPayload {
  const w = s.world;
  const heights = new Uint8Array(chunks.length * CHUNK_CELLS);
  const terrain = new Uint8Array(chunks.length * CHUNK_CELLS);
  chunks.forEach((ch, i) => {
    const x0 = (ch % w.chunksX) * CHUNK;
    const y0 = ((ch / w.chunksX) | 0) * CHUNK;
    for (let y = 0; y < CHUNK; y++) {
      const src = (y0 + y) * w.width + x0;
      heights.set(w.heights.subarray(src, src + CHUNK), i * CHUNK_CELLS + y * CHUNK);
      terrain.set(w.terrain.subarray(src, src + CHUNK), i * CHUNK_CELLS + y * CHUNK);
    }
  });
  return { chunks: Int32Array.from(chunks), heights, terrain };
}

function publish(s: Sim, stepMs: number): void {
  const hash = s.tick % HASH_INTERVAL_TICKS === 0 ? s.stateHash() : 0;
  if (hash !== 0) post({ type: "hash", tick: s.tick, hash });
  if (s.events.length > 0) post({ type: "events", tick: s.tick, events: s.events });
  const dirty = s.world.takeDirtyChunks().sort((a, b) => a - b);
  if (dirty.length > 0) {
    const p = terrainPayload(s, dirty);
    post({ type: "terrain", tick: s.tick, ...p }, [p.chunks.buffer, p.heights.buffer, p.terrain.buffer]);
  }
  if (sab) {
    publishShared(s, sab, hash);
    post({ type: "snapshot", tick: s.tick, stepMs });
    return;
  }
  const buffer = pool.pop();
  if (!buffer) return; // main thread still holds both buffers; it keeps the latest one
  writeSnapshot(s, new Int32Array(buffer), hash);
  post({ type: "snapshot", tick: s.tick, buffer, stepMs }, [buffer]);
}

function stepOnce(s: Sim): boolean {
  let cmds: Command[] | undefined;
  if (mode === "lockstep") {
    cmds = turns.get(s.tick);
    if (!cmds) return false; // stall: waiting for the relay
    turns.delete(s.tick);
  }
  const t0 = performance.now();
  s.step(cmds);
  publish(s, performance.now() - t0);
  return true;
}

function loop(): void {
  timer = undefined;
  const s = sim;
  if (!s || !running) return;
  const now = performance.now();
  // Catch up at most 5 ticks per wake (e.g. after a hidden-tab throttle).
  let budget = 5;
  while (now >= nextTickAt && budget-- > 0) {
    if (!stepOnce(s)) break;
    nextTickAt += TICK_MS;
  }
  if (now - nextTickAt > TICK_MS * 20) nextTickAt = now; // too far behind: resync clock
  timer = setTimeout(loop, Math.max(0, nextTickAt - performance.now()));
}

function start(): void {
  if (timer !== undefined) clearTimeout(timer);
  nextTickAt = performance.now();
  loop();
}

self.onmessage = (ev: { data: ToWorker }) => {
  const msg = ev.data;
  try {
    switch (msg.type) {
      case "init": {
        sim = new Sim(msg.config);
        mode = msg.mode;
        inputDelay = msg.inputDelayTicks;
        sab = msg.sab;
        if (sab) initShared(sab);
        else pool.push(new ArrayBuffer(SNAPSHOT_BYTES), new ArrayBuffer(SNAPSHOT_BYTES));
        const w = sim.world;
        post({
          type: "ready",
          simVersion: sim.version,
          width: w.width,
          height: w.height,
          chunksX: w.chunksX,
          chunksY: w.chunksY,
          heights: w.heights.slice(),
          terrain: w.terrain.slice(),
          flags: w.flags.slice(),
          shared: sab !== undefined,
        });
        w.takeDirtyChunks();
        start();
        return;
      }
      case "commands":
        if (sim && mode === "local") sim.enqueue(sim.tick + inputDelay, msg.commands);
        return;
      case "turn":
        turns.set(msg.tick, msg.commands);
        return;
      case "release":
        if (msg.buffer.byteLength === SNAPSHOT_BYTES && pool.length < 2) pool.push(msg.buffer);
        return;
      case "setRunning":
        running = msg.running;
        if (running) start();
        return;
    }
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
