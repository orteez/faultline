/**
 * Struct-of-arrays entity storage (bitECS-style). Entity ids are u16 indices.
 *
 * Deterministic id recycling: freed ids go to the tail of a FIFO ring and are
 * reused oldest-first, but only once at least RECYCLE_DELAY ids are waiting.
 * Until then fresh ids are handed out. This makes stale ids in in-flight
 * commands (issued up to inputDelay ticks earlier) very unlikely to alias a new
 * entity; `gen` lets systems detect it when it does happen.
 *
 * Iteration is always by ascending id over [0, highWater) — never over a Map/Set.
 */
import { MAX_ENTITIES } from "./constants.ts";

export const EntityType = {
  None: 0,
  Hub: 1,
  Unit: 2,
  Dozer: 3,
} as const;
export type EntityType = (typeof EntityType)[keyof typeof EntityType];

export const RECYCLE_DELAY = 64;
export const NO_ENTITY = 0xffff;

export class EntityStore {
  readonly capacity: number;
  readonly alive: Uint8Array;
  readonly gen: Uint16Array;
  readonly type: Uint16Array;
  readonly owner: Uint8Array;
  readonly hp: Int32Array;
  /** Q16.16 metres. */
  readonly posX: Int32Array;
  readonly posY: Int32Array;
  /** Movement target (Q16.16 metres); valid when moving[id] = 1. */
  readonly targetX: Int32Array;
  readonly targetY: Int32Array;
  readonly moving: Uint8Array;
  /** Speed in Q16.16 metres per tick. */
  readonly speed: Int32Array;

  /** One past the highest id ever allocated. */
  highWater = 0;
  count = 0;
  private readonly freeRing: Uint16Array;
  private freeHead = 0;
  private freeLen = 0;

  constructor(capacity: number = MAX_ENTITIES) {
    if (capacity > NO_ENTITY) throw new RangeError("entity capacity exceeds u16 id space");
    this.capacity = capacity;
    this.alive = new Uint8Array(capacity);
    this.gen = new Uint16Array(capacity);
    this.type = new Uint16Array(capacity);
    this.owner = new Uint8Array(capacity);
    this.hp = new Int32Array(capacity);
    this.posX = new Int32Array(capacity);
    this.posY = new Int32Array(capacity);
    this.targetX = new Int32Array(capacity);
    this.targetY = new Int32Array(capacity);
    this.moving = new Uint8Array(capacity);
    this.speed = new Int32Array(capacity);
    this.freeRing = new Uint16Array(capacity);
  }

  /** Allocates an id, or returns NO_ENTITY if full. */
  create(type: number, owner: number, x: number, y: number, hp: number): number {
    let id: number;
    if (this.freeLen >= RECYCLE_DELAY || (this.highWater >= this.capacity && this.freeLen > 0)) {
      id = this.freeRing[this.freeHead];
      this.freeHead = (this.freeHead + 1) % this.capacity;
      this.freeLen--;
    } else if (this.highWater < this.capacity) {
      id = this.highWater++;
    } else {
      return NO_ENTITY;
    }
    this.alive[id] = 1;
    this.type[id] = type;
    this.owner[id] = owner;
    this.hp[id] = hp;
    this.posX[id] = x | 0;
    this.posY[id] = y | 0;
    this.targetX[id] = x | 0;
    this.targetY[id] = y | 0;
    this.moving[id] = 0;
    this.speed[id] = 0;
    this.count++;
    return id;
  }

  destroy(id: number): void {
    if (!this.isAlive(id)) return;
    this.alive[id] = 0;
    this.gen[id] = (this.gen[id] + 1) & 0xffff;
    this.type[id] = 0;
    this.moving[id] = 0;
    this.count--;
    const tail = (this.freeHead + this.freeLen) % this.capacity;
    this.freeRing[tail] = id;
    this.freeLen++;
  }

  isAlive(id: number): boolean {
    return id >= 0 && id < this.highWater && this.alive[id] === 1;
  }

  /** Bookkeeping that must be part of the state hash / snapshots. */
  allocatorState(): Int32Array {
    return Int32Array.of(this.highWater, this.count, this.freeHead, this.freeLen);
  }

  /** Ordered free list (oldest first) — included in the state hash. */
  freeList(): Uint16Array {
    const out = new Uint16Array(this.freeLen);
    for (let i = 0; i < this.freeLen; i++) out[i] = this.freeRing[(this.freeHead + i) % this.capacity];
    return out;
  }
}
