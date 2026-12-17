/**
 * Flow-field cache (ADR-0009 level 2): one 8-direction field per (destination, chunk).
 *
 * Set-associative: FLOW_CACHE_SETS sets × FLOW_CACHE_WAYS ways, the set chosen by an integer hash
 * of the key. Eviction is LRU by last-used tick inside the set (ties → lowest way), so it is fully
 * deterministic and needs no tombstones. A slot remembers the chunk revision and route version it
 * was built against; the caller decides whether that is current, and may keep using a stale field
 * until its replacement is built (FL-018).
 */
import { CHUNK_CELLS, FLOW_CACHE_SETS, FLOW_CACHE_WAYS } from "../constants.ts";
import { fnv1aBytes } from "../hash.ts";

export const NO_KEY = 0xffff;

export class FlowCache {
  readonly slots = FLOW_CACHE_SETS * FLOW_CACHE_WAYS;
  readonly keyDest = new Uint16Array(this.slots).fill(NO_KEY);
  readonly keyChunk = new Uint16Array(this.slots);
  /** World chunk revision the field was built against. */
  readonly rev = new Uint32Array(this.slots);
  /** Destination route version the field was built against. */
  readonly routeVer = new Uint32Array(this.slots);
  readonly lastUsed = new Int32Array(this.slots).fill(-1);
  /** FNV-1a of the field's directions (lets the state hash cover field contents cheaply). */
  readonly sum = new Uint32Array(this.slots);
  /** Directions, CHUNK_CELLS per slot. */
  readonly dir = new Uint8Array(this.slots * CHUNK_CELLS);
  evictions = 0;

  private setOf(dest: number, chunk: number): number {
    const h = (Math.imul(dest + 1, 0x9e3779b1) ^ Math.imul(chunk + 1, 0x85ebca77)) >>> 0;
    return (h >>> 16) % FLOW_CACHE_SETS;
  }

  find(dest: number, chunk: number): number {
    const s0 = this.setOf(dest, chunk) * FLOW_CACHE_WAYS;
    for (let i = s0; i < s0 + FLOW_CACHE_WAYS; i++)
      if (this.keyDest[i] === dest && this.keyChunk[i] === chunk) return i;
    return -1;
  }

  /** Slot for (dest, chunk): existing, else an empty way, else the set's least recently used way. */
  claim(dest: number, chunk: number): number {
    const s0 = this.setOf(dest, chunk) * FLOW_CACHE_WAYS;
    let empty = -1;
    let lru = s0;
    for (let i = s0; i < s0 + FLOW_CACHE_WAYS; i++) {
      if (this.keyDest[i] === dest && this.keyChunk[i] === chunk) return i;
      if (this.keyDest[i] === NO_KEY) {
        if (empty < 0) empty = i;
      } else if (this.lastUsed[i] < this.lastUsed[lru]) lru = i;
    }
    const slot = empty >= 0 ? empty : lru;
    if (empty < 0) this.evictions++;
    this.keyDest[slot] = dest;
    this.keyChunk[slot] = chunk;
    this.rev[slot] = 0;
    this.routeVer[slot] = 0;
    return slot;
  }

  /** Stores directions for `slot` and records what they were built against. */
  store(slot: number, dirs: Uint8Array, rev: number, routeVer: number, tick: number): void {
    this.dir.set(dirs, slot * CHUNK_CELLS);
    this.rev[slot] = rev;
    this.routeVer[slot] = routeVer;
    this.lastUsed[slot] = tick;
    this.sum[slot] = fnv1aBytes(dirs);
  }

  /** Drops every field of `dest` (its record is being recycled for another goal). */
  purgeDest(dest: number): void {
    for (let i = 0; i < this.slots; i++) {
      if (this.keyDest[i] !== dest) continue;
      this.keyDest[i] = NO_KEY;
      this.keyChunk[i] = 0;
      this.rev[i] = 0;
      this.routeVer[i] = 0;
      this.lastUsed[i] = -1;
      this.sum[i] = 0;
    }
  }

  /** Metadata columns in a fixed order (state hash). */
  hashColumns(): ArrayBufferView[] {
    return [this.keyDest, this.keyChunk, this.rev, this.routeVer, this.lastUsed, this.sum];
  }
}
