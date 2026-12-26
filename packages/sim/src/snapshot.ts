/**
 * Render snapshot: a flat Int32Array the worker fills each tick and the main thread
 * reads to interpolate. Transport is either a transferable ArrayBuffer double-buffer
 * (postMessage) or a SharedArrayBuffer when `crossOriginIsolated` (ADR decision 4).
 *
 * Layout (int32 words):
 *   [0] tick   [1] entityCount   [2] stateHash (0 if not computed)   [3] reserved
 *   [4..11] supply per player (Q16.16)
 *   then entityCount records of SNAPSHOT_STRIDE words:
 *     id | type | owner | posX | posY | hp | maxHp | def | flags | targetId
 */
import { MAX_ENTITIES, MAX_PLAYERS, STATUS_SLOTS } from "./constants.ts";
import { NO_ENTITY, StatusSlot } from "./entities.ts";
import type { Sim } from "./sim.ts";
import { isEntrenched } from "./systems.ts";

export const SNAPSHOT_HEADER = 4 + MAX_PLAYERS;
export const SNAPSHOT_STRIDE = 10;
export const SNAPSHOT_INTS = SNAPSHOT_HEADER + SNAPSHOT_STRIDE * MAX_ENTITIES;
export const SNAPSHOT_BYTES = SNAPSHOT_INTS * 4;

export const SnapField = {
  Id: 0,
  Type: 1,
  Owner: 2,
  X: 3,
  Y: 4,
  Hp: 5,
  MaxHp: 6,
  Def: 7,
  Flags: 8,
  TargetId: 9,
} as const;

export const SnapEntityFlag = {
  Building: 1,
  Engaged: 2,
  Terraforming: 4,
  Entrenched: 8,
  Corroded: 16,
  Slowed: 32,
} as const;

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
    out[o + 6] = e.maxHp[id];
    out[o + 7] = e.def[id];
    const base = id * STATUS_SLOTS;
    out[o + 8] =
      (e.buildLeft[id] > 0 ? SnapEntityFlag.Building : 0) |
      (e.engaged[id] ? SnapEntityFlag.Engaged : 0) |
      (e.jobProgress[id] > 0 ? SnapEntityFlag.Terraforming : 0) |
      (isEntrenched(sim, id) ? SnapEntityFlag.Entrenched : 0) |
      (e.statusUntil[base + StatusSlot.Corroded] > sim.tick ? SnapEntityFlag.Corroded : 0) |
      (e.statusUntil[base + StatusSlot.Slow] > sim.tick ? SnapEntityFlag.Slowed : 0);
    out[o + 9] = e.engaged[id] ? e.target[id] : NO_ENTITY;
    o += SNAPSHOT_STRIDE;
    n++;
  }
  out[1] = n;
  return o;
}

/**
 * SharedArrayBuffer layout: lock-free triple buffer (ADR-0006).
 *   ctrl[0] = MIDDLE (`slotIndex | dirtyBit`, where `dirtyBit = 4`; initial `1`)
 *   ctrl[1] = SEQ (incremented by the worker after each publish; initial `0`)
 *   ctrl[2] = WRITER_SLOT (worker-private slot index; initial `0`)
 *   ctrl[3] = READER_SLOT (main-thread-private slot index; initial `2`)
 * Followed by three full snapshot slots (`slots[0..2]`).
 */
export const SHARED_SLOTS = 3;
export const SHARED_CTRL_INTS = 4;
export const SHARED_SNAPSHOT_BYTES = (SHARED_CTRL_INTS + SHARED_SLOTS * SNAPSHOT_INTS) * 4;

const SHARED_SLOT_MASK = 3;
const SHARED_DIRTY_BIT = 4;

export function sharedViews(sab: SharedArrayBuffer): {
  ctrl: Int32Array;
  slots: [Int32Array, Int32Array, Int32Array];
} {
  const ctrl = new Int32Array(sab, 0, SHARED_CTRL_INTS);
  const s0 = new Int32Array(sab, SHARED_CTRL_INTS * 4, SNAPSHOT_INTS);
  const s1 = new Int32Array(sab, (SHARED_CTRL_INTS + SNAPSHOT_INTS) * 4, SNAPSHOT_INTS);
  const s2 = new Int32Array(sab, (SHARED_CTRL_INTS + 2 * SNAPSHOT_INTS) * 4, SNAPSHOT_INTS);
  return { ctrl, slots: [s0, s1, s2] };
}

/** Worker side: write into the private back slot, swap it into MIDDLE marked dirty, bump SEQ. */
export function publishShared(sim: Sim, sab: SharedArrayBuffer, hash = 0): void {
  const { ctrl, slots } = sharedViews(sab);
  const back = ctrl[2];
  writeSnapshot(sim, slots[back], hash);
  const prev = Atomics.exchange(ctrl, 0, back | SHARED_DIRTY_BIT);
  ctrl[2] = prev & SHARED_SLOT_MASK;
  Atomics.add(ctrl, 1, 1);
}

/**
 * Main-thread side: claim the newest unread snapshot slot in O(1) without copying.
 * Returns `null` when no new snapshot has been published since the last claim.
 */
export function claimShared(sab: SharedArrayBuffer): { view: Int32Array; seq: number } | null {
  const { ctrl, slots } = sharedViews(sab);
  if ((Atomics.load(ctrl, 0) & SHARED_DIRTY_BIT) === 0) return null;
  const front = ctrl[3];
  const prev = Atomics.exchange(ctrl, 0, front);
  const claimed = prev & SHARED_SLOT_MASK;
  ctrl[3] = claimed;
  return { view: slots[claimed], seq: Atomics.load(ctrl, 1) };
}

/**
 * Main-thread side: claim the latest slot (if dirty) and copy active words into `into`.
 * Returns the sequence number read, or -1 if nothing has been published yet.
 */
export function readShared(sab: SharedArrayBuffer, into: Int32Array): number {
  const claimed = claimShared(sab);
  if (claimed) {
    const words = SNAPSHOT_HEADER + claimed.view[1] * SNAPSHOT_STRIDE;
    into.set(claimed.view.subarray(0, words));
    return claimed.seq;
  }
  const { ctrl, slots } = sharedViews(sab);
  const seq = Atomics.load(ctrl, 1);
  if (seq === 0) return -1;
  const src = slots[ctrl[3]];
  const words = SNAPSHOT_HEADER + src[1] * SNAPSHOT_STRIDE;
  into.set(src.subarray(0, words));
  return seq;
}

export function initShared(sab: SharedArrayBuffer): void {
  const { ctrl } = sharedViews(sab);
  Atomics.store(ctrl, 0, 1);
  Atomics.store(ctrl, 1, 0);
  Atomics.store(ctrl, 2, 0);
  Atomics.store(ctrl, 3, 2);
}
