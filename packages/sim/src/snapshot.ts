/**
 * Render snapshot: a flat Int32Array the worker fills each tick and the main thread
 * reads to interpolate. Transport is either a transferable ArrayBuffer double-buffer
 * (postMessage) or a SharedArrayBuffer when `crossOriginIsolated` (ADR decision 4).
 *
 * Layout (int32 words):
 *   [0] tick   [1] entityCount   [2] stateHash (0 if not computed)   [3] reserved
 *   [4..11] supply per player (Q16.16)
 *   then entityCount records of SNAPSHOT_STRIDE words:
 *     id | type | owner | posX | posY | hp
 */
import { MAX_ENTITIES, MAX_PLAYERS } from "./constants.ts";
import type { Sim } from "./sim.ts";

export const SNAPSHOT_HEADER = 4 + MAX_PLAYERS;
export const SNAPSHOT_STRIDE = 6;
export const SNAPSHOT_INTS = SNAPSHOT_HEADER + SNAPSHOT_STRIDE * MAX_ENTITIES;
export const SNAPSHOT_BYTES = SNAPSHOT_INTS * 4;

export const SnapField = { Id: 0, Type: 1, Owner: 2, X: 3, Y: 4, Hp: 5 } as const;

/** Writes the snapshot into `out`; returns words used. */
export function writeSnapshot(sim: Sim, out: Int32Array, hash = 0): number {
  const e = sim.world.entities;
  out[0] = sim.tick;
  out[2] = hash | 0;
  out[3] = 0;
  for (let p = 0; p < MAX_PLAYERS; p++) out[4 + p] = sim.world.supply[p];
  let o = SNAPSHOT_HEADER;
  let n = 0;
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id]) continue;
    out[o] = id;
    out[o + 1] = e.type[id];
    out[o + 2] = e.owner[id];
    out[o + 3] = e.posX[id];
    out[o + 4] = e.posY[id];
    out[o + 5] = e.hp[id];
    o += SNAPSHOT_STRIDE;
    n++;
  }
  out[1] = n;
  return o;
}

/**
 * SharedArrayBuffer layout: Int32 control words then two snapshot slots.
 *   ctrl[0] = index of the latest complete slot (-1 = none)
 *   ctrl[1] = sequence number (incremented after each publish)
 */
export const SHARED_CTRL_INTS = 4;
export const SHARED_SNAPSHOT_BYTES = (SHARED_CTRL_INTS + 2 * SNAPSHOT_INTS) * 4;

export function sharedViews(sab: SharedArrayBuffer): { ctrl: Int32Array; slots: [Int32Array, Int32Array] } {
  const ctrl = new Int32Array(sab, 0, SHARED_CTRL_INTS);
  const s0 = new Int32Array(sab, SHARED_CTRL_INTS * 4, SNAPSHOT_INTS);
  const s1 = new Int32Array(sab, (SHARED_CTRL_INTS + SNAPSHOT_INTS) * 4, SNAPSHOT_INTS);
  return { ctrl, slots: [s0, s1] };
}

/** Worker side: write into the slot that is not the latest, then publish it. */
export function publishShared(sim: Sim, sab: SharedArrayBuffer, hash = 0): void {
  const { ctrl, slots } = sharedViews(sab);
  const latest = Atomics.load(ctrl, 0);
  const slot = latest === 0 ? 1 : 0;
  writeSnapshot(sim, slots[slot], hash);
  Atomics.store(ctrl, 0, slot);
  Atomics.add(ctrl, 1, 1);
}

/**
 * Main-thread side: copy the latest slot into `into`. Returns the sequence number
 * read, or -1 if nothing is published yet. Copy is retried if the worker published
 * twice during the copy (seqlock-style), which at 20 Hz essentially never happens.
 */
export function readShared(sab: SharedArrayBuffer, into: Int32Array): number {
  const { ctrl, slots } = sharedViews(sab);
  for (let attempt = 0; attempt < 3; attempt++) {
    const seq = Atomics.load(ctrl, 1);
    const slot = Atomics.load(ctrl, 0);
    if (slot < 0) return -1;
    const src = slots[slot];
    const words = SNAPSHOT_HEADER + src[1] * SNAPSHOT_STRIDE;
    into.set(src.subarray(0, words));
    if (Atomics.load(ctrl, 1) - seq < 2) return seq;
  }
  return Atomics.load(ctrl, 1);
}

export function initShared(sab: SharedArrayBuffer): void {
  const { ctrl } = sharedViews(sab);
  Atomics.store(ctrl, 0, -1);
  Atomics.store(ctrl, 1, 0);
}
