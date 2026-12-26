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
 * Every column is hashed (see `hashColumns`), so adding one is a SIM_VERSION bump.
 */
import { MAX_ENTITIES, PROD_QUEUE_MAX, STATUS_SLOTS } from "./constants.ts";

export const EntityType = {
  None: 0,
  Hub: 1,
  Unit: 2,
  /** A unit whose def can terraform (Dozer / Burrow Beetle). Same columns as Unit. */
  Dozer: 3,
  /** Socket building, turret, or power-spawned structure (def = building index). */
  Building: 4,
} as const;
export type EntityType = (typeof EntityType)[keyof typeof EntityType];

/** What a unit is currently doing (entities.order). */
export const Order = {
  Idle: 0,
  Move: 1,
  AttackMove: 2,
  Attack: 3,
  Terraform: 4,
} as const;
export type Order = (typeof Order)[keyof typeof Order];

/** Index into the per-entity status columns. */
export const StatusSlot = {
  Slow: 0,
  Haste: 1,
  Stun: 2,
  Root: 3,
  DamageBuff: 4,
  RangeBuff: 5,
  Heal: 6,
  VehicleBlock: 7,
  /** Sight reduction in percent (ADR-0033). Only written when fog is on. */
  Blind: 8,
  /** Hit by a sweeping damage effect: `statusMag` names the sweep, so that one sweep hits an entity once. */
  Swept: 9,
  /** Verdant corrosive weapon debuff: target takes bonus weapon damage while active. */
  Corroded: 10,
} as const;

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

  // ---- gameplay columns (SIM_VERSION 2)
  /** Content index: unit def for Unit/Dozer, building def for Hub/Building. 0xffff = none. */
  readonly def: Uint16Array;
  readonly team: Uint8Array;
  readonly maxHp: Int32Array;
  readonly order: Uint8Array;
  /** Attack target id + its generation when assigned (stale-id guard). */
  readonly target: Uint16Array;
  readonly targetGen: Uint16Array;
  /** Tick at which the weapon can fire next. */
  readonly cooldown: Int32Array;
  /** 1 while firing at a target in range (movement holds still). */
  readonly engaged: Uint8Array;
  /** Consecutive blocked movement ticks. */
  readonly stuck: Uint8Array;
  /** Construction ticks remaining (0 = complete / not a structure). */
  readonly buildLeft: Int32Array;
  /** Socket buildings: owning hub id and slot index. */
  readonly parent: Uint16Array;
  readonly slot: Uint8Array;
  /** Extractors: bound resource node index, -1 none. */
  readonly node: Int16Array;
  /** Production queue: unit def indices (PROD_QUEUE_MAX per entity). */
  readonly prodQueue: Uint16Array;
  readonly prodLen: Uint8Array;
  readonly prodProgress: Int32Array;
  /** Despawn tick (power-spawned things); 0 = never. */
  readonly expire: Int32Array;
  /** Last tick this entity took damage (-1 never). */
  readonly lastHit: Int32Array;
  /** Dozer job: target cell, delta, radius, progress ticks. */
  readonly jobX: Int16Array;
  readonly jobY: Int16Array;
  readonly jobDelta: Int8Array;
  readonly jobRadius: Uint8Array;
  readonly jobProgress: Int32Array;
  /** Cell where a unit's current target was last visible to its team (fog only). */
  readonly seenX: Int16Array;
  readonly seenY: Int16Array;
  /** Combat veterancy XP and rank (0..3, Kade passive). */
  readonly xp: Uint16Array;
  readonly vetRank: Uint8Array;
  /** 1 while burrowed (Vex infantry passive). */
  readonly burrowed: Uint8Array;
  /** Consecutive stationary ticks (`moving === 0`) for Vanguard `entrench` units. */
  readonly stillTicks: Uint16Array;
  /** Linked entity id (Vex paired tunnel mouths), NO_ENTITY if unlinked. */
  readonly linkEntity: Uint16Array;
  /** Age in ticks since completion (Sylva Seed Pod growth). */
  readonly ageTicks: Int32Array;
  /** Status effects: until-tick and magnitude per StatusSlot. */
  readonly statusUntil: Int32Array;
  readonly statusMag: Int32Array;

  /** One past the highest id ever allocated. */
  highWater = 0;
  count = 0;
  private readonly freeRing: Uint16Array;
  private freeHead = 0;
  private freeLen = 0;
  private readonly alloc = new Int32Array(4);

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
    this.def = new Uint16Array(capacity);
    this.team = new Uint8Array(capacity);
    this.maxHp = new Int32Array(capacity);
    this.order = new Uint8Array(capacity);
    this.target = new Uint16Array(capacity);
    this.targetGen = new Uint16Array(capacity);
    this.cooldown = new Int32Array(capacity);
    this.engaged = new Uint8Array(capacity);
    this.stuck = new Uint8Array(capacity);
    this.buildLeft = new Int32Array(capacity);
    this.parent = new Uint16Array(capacity);
    this.slot = new Uint8Array(capacity);
    this.node = new Int16Array(capacity);
    this.prodQueue = new Uint16Array(capacity * PROD_QUEUE_MAX);
    this.prodLen = new Uint8Array(capacity);
    this.prodProgress = new Int32Array(capacity);
    this.expire = new Int32Array(capacity);
    this.lastHit = new Int32Array(capacity);
    this.jobX = new Int16Array(capacity);
    this.jobY = new Int16Array(capacity);
    this.jobDelta = new Int8Array(capacity);
    this.jobRadius = new Uint8Array(capacity);
    this.jobProgress = new Int32Array(capacity);
    this.seenX = new Int16Array(capacity);
    this.seenY = new Int16Array(capacity);
    this.xp = new Uint16Array(capacity);
    this.vetRank = new Uint8Array(capacity);
    this.burrowed = new Uint8Array(capacity);
    this.stillTicks = new Uint16Array(capacity);
    this.linkEntity = new Uint16Array(capacity).fill(NO_ENTITY);
    this.ageTicks = new Int32Array(capacity);
    this.statusUntil = new Int32Array(capacity * STATUS_SLOTS);
    this.statusMag = new Int32Array(capacity * STATUS_SLOTS);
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
    this.def[id] = 0xffff;
    this.team[id] = owner;
    this.maxHp[id] = hp;
    this.order[id] = Order.Idle;
    this.target[id] = NO_ENTITY;
    this.targetGen[id] = 0;
    this.cooldown[id] = 0;
    this.engaged[id] = 0;
    this.stuck[id] = 0;
    this.buildLeft[id] = 0;
    this.parent[id] = NO_ENTITY;
    this.slot[id] = 0;
    this.node[id] = -1;
    this.prodLen[id] = 0;
    this.prodProgress[id] = 0;
    this.prodQueue.fill(0, id * PROD_QUEUE_MAX, (id + 1) * PROD_QUEUE_MAX);
    this.expire[id] = 0;
    this.lastHit[id] = -1;
    this.jobX[id] = 0;
    this.jobY[id] = 0;
    this.jobDelta[id] = 0;
    this.jobRadius[id] = 0;
    this.jobProgress[id] = 0;
    this.seenX[id] = 0;
    this.seenY[id] = 0;
    this.xp[id] = 0;
    this.vetRank[id] = 0;
    this.burrowed[id] = 0;
    this.stillTicks[id] = 0;
    this.linkEntity[id] = NO_ENTITY;
    this.ageTicks[id] = 0;
    this.statusUntil.fill(0, id * STATUS_SLOTS, (id + 1) * STATUS_SLOTS);
    this.statusMag.fill(0, id * STATUS_SLOTS, (id + 1) * STATUS_SLOTS);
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

  /** True for Unit and Dozer entities (the things players move). */
  isUnit(id: number): boolean {
    const t = this.type[id];
    return t === EntityType.Unit || t === EntityType.Dozer;
  }

  /** Bookkeeping that must be part of the state hash / snapshots. */
  allocatorState(): Int32Array {
    this.alloc[0] = this.highWater;
    this.alloc[1] = this.count;
    this.alloc[2] = this.freeHead;
    this.alloc[3] = this.freeLen;
    return this.alloc;
  }

  /** Ordered free list (oldest first) — included in the state hash. */
  freeList(): Uint16Array {
    const out = new Uint16Array(this.freeLen);
    for (let i = 0; i < this.freeLen; i++) out[i] = this.freeRing[(this.freeHead + i) % this.capacity];
    return out;
  }

  /** Restores allocator bookkeeping and FIFO free ring from a snapshot. */
  restoreAllocator(highWater: number, count: number, freeHead: number, freeLen: number, freeList: Uint16Array): void {
    this.highWater = highWater;
    this.count = count;
    this.freeHead = freeHead % this.capacity;
    this.freeLen = freeLen;
    this.freeRing.fill(0);
    for (let i = 0; i < freeLen; i++) {
      this.freeRing[(this.freeHead + i) % this.capacity] = freeList[i];
    }
  }

  /** Every per-entity column, trimmed to [0, highWater), in a fixed order (state hash). */
  hashColumns(): ArrayBufferView[] {
    const n = this.highWater;
    const cols: ArrayBufferView[] = [
      this.alive,
      this.gen,
      this.type,
      this.owner,
      this.hp,
      this.posX,
      this.posY,
      this.targetX,
      this.targetY,
      this.moving,
      this.speed,
      this.def,
      this.team,
      this.maxHp,
      this.order,
      this.target,
      this.targetGen,
      this.cooldown,
      this.engaged,
      this.stuck,
      this.buildLeft,
      this.parent,
      this.slot,
      this.node,
      this.prodLen,
      this.prodProgress,
      this.expire,
      this.lastHit,
      this.jobX,
      this.jobY,
      this.jobDelta,
      this.jobRadius,
      this.jobProgress,
      this.xp,
      this.vetRank,
      this.burrowed,
      this.stillTicks,
      this.linkEntity,
      this.ageTicks,
      this.seenX,
      this.seenY,
    ].map((a) => a.subarray(0, n));
    cols.push(this.prodQueue.subarray(0, n * PROD_QUEUE_MAX));
    cols.push(this.statusUntil.subarray(0, n * STATUS_SLOTS));
    cols.push(this.statusMag.subarray(0, n * STATUS_SLOTS));
    return cols;
  }
}
