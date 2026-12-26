/**
 * Full deterministic simulation state snapshot codec ("FLS1", ADR-0014 §2).
 *
 * Serializes every piece of mutable simulation state needed to resume bit-identically
 * (reconnect, refresh, replay seeking, background-tab jump). Flow-field caches and
 * graph epochs are preserved, and portal graphs and route distances are rebuilt as they were even
 * when the terrain has changed since they were computed (see pathing.ts), so
 * `deserializeSimState(serializeSimState(sim))` has the same `stateHash()` and continues identically.
 * Queued commands (`Sim.enqueue`) and `MatchStats` are not state and are not saved.
 *
 * Zero banned APIs (ADR-0003/0004) and zero DOM dependencies.
 */
import { MAX_DESTS, MAX_PENDING_EFFECTS, MAX_PLAYERS, MAX_PROJECTILES, SLOTS_PER_HUB } from "./constants.ts";
import { disasterModeName } from "./disasters.ts";
import { NO_ENTITY } from "./entities.ts";
import type { GameContent } from "./game-content.ts";
import type { SimMap } from "./mapload.ts";
import { MOVE_CLASS_COUNT } from "./pathing/classes.ts";
import type { PathingSnapshotData } from "./pathing/pathing.ts";
import { ProjectilePool } from "./projectiles.ts";
import { Sim } from "./sim.ts";

export const STATE_SNAPSHOT_MAGIC = "FLS1";
export const STATE_SNAPSHOT_FORMAT_VERSION = 6;

const MAGIC_BYTES = [0x46, 0x4c, 0x53, 0x31] as const;

type TypedArrayView = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array;

class ByteWriter {
  private buf = new Uint8Array(4096);
  private view = new DataView(this.buf.buffer);
  private o = 0;

  private ensure(n: number): void {
    if (this.o + n <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.o + n) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.o));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.view.setUint8(this.o++, v & 0xff);
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.o, v & 0xffff, true);
    this.o += 2;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.o, v | 0, true);
    this.o += 4;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.o, v >>> 0, true);
    this.o += 4;
  }

  ascii(s: string): void {
    const len = Math.min(255, s.length);
    this.u8(len);
    this.ensure(len);
    for (let i = 0; i < len; i++) this.buf[this.o++] = s.charCodeAt(i) & 0x7f;
  }

  bytes(src: Uint8Array): void {
    this.u32(src.byteLength);
    this.ensure(src.byteLength);
    this.buf.set(src, this.o);
    this.o += src.byteLength;
  }

  typedArray(arr: ArrayBufferView): void {
    const raw = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    this.bytes(raw);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.o);
  }
}

class ByteReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private o = 0;

  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): void {
    if (n < 0 || this.o + n > this.buf.length) {
      throw new Error(`state snapshot truncated (need ${n} bytes at offset ${this.o}, length ${this.buf.length})`);
    }
  }

  u8(): number {
    this.need(1);
    return this.view.getUint8(this.o++);
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.o, true);
    this.o += 4;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.o, true);
    this.o += 4;
    return v;
  }

  ascii(): string {
    const len = this.u8();
    this.need(len);
    let out = "";
    for (let i = 0; i < len; i++) out += String.fromCharCode(this.buf[this.o++]);
    return out;
  }

  bytes(): Uint8Array {
    const len = this.u32();
    this.need(len);
    const out = this.buf.slice(this.o, this.o + len);
    this.o += len;
    return out;
  }

  readInto(target: ArrayBufferView): void {
    const len = this.u32();
    if (len !== target.byteLength) {
      throw new Error(`state snapshot length mismatch: got ${len} bytes, expected ${target.byteLength}`);
    }
    this.need(len);
    new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(this.buf.subarray(this.o, this.o + len));
    this.o += len;
  }

  readU8(): Uint8Array {
    return this.bytes();
  }

  readU16(): Uint16Array {
    const raw = this.bytes();
    if (raw.byteLength % 2 !== 0) throw new Error("state snapshot misaligned u16 array");
    const out = new Uint16Array(raw.byteLength / 2);
    new Uint8Array(out.buffer).set(raw);
    return out;
  }

  readI16(): Int16Array {
    const raw = this.bytes();
    if (raw.byteLength % 2 !== 0) throw new Error("state snapshot misaligned i16 array");
    const out = new Int16Array(raw.byteLength / 2);
    new Uint8Array(out.buffer).set(raw);
    return out;
  }

  readU32(): Uint32Array {
    const raw = this.bytes();
    if (raw.byteLength % 4 !== 0) throw new Error("state snapshot misaligned u32 array");
    const out = new Uint32Array(raw.byteLength / 4);
    new Uint8Array(out.buffer).set(raw);
    return out;
  }

  readI32(): Int32Array {
    const raw = this.bytes();
    if (raw.byteLength % 4 !== 0) throw new Error("state snapshot misaligned i32 array");
    const out = new Int32Array(raw.byteLength / 4);
    new Uint8Array(out.buffer).set(raw);
    return out;
  }
}

/** Serializes the full deterministic state of `sim` into a compact binary `FLS1` buffer. */
export function serializeSimState(sim: Sim): Uint8Array {
  const w = new ByteWriter();
  const world = sim.world;
  const e = world.entities;
  const cfg = sim.config;
  const hash = sim.stateHash();

  // Header
  for (let i = 0; i < MAGIC_BYTES.length; i++) w.u8(MAGIC_BYTES[i]);
  w.u16(STATE_SNAPSHOT_FORMAT_VERSION);
  w.u16(sim.version);
  w.u32(hash);
  w.u32(sim.tick);

  // Config
  w.u32(cfg.seed);
  w.u16(cfg.width);
  w.u16(cfg.height);
  w.u8(cfg.players);
  w.i32(cfg.startingSupply);
  w.u8(cfg.chargeTerraform ? 1 : 0);
  w.u8(cfg.allowUnitlessTerraform ? 1 : 0);
  // The fog bitsets are sized by team count, so teams must be known before the Sim is rebuilt.
  w.u8(cfg.fog ? 1 : 0);
  for (let p = 0; p < cfg.players; p++) w.u8(sim.players.team[p]);
  w.u32(cfg.maxTicks);
  w.u8(cfg.disasters);
  w.ascii(cfg.mode);
  w.ascii(cfg.biome);

  // World arrays
  w.typedArray(world.heights);
  w.typedArray(world.baseHeights);
  w.typedArray(world.terrain);
  w.typedArray(world.flags);
  w.typedArray(world.anchor);
  w.typedArray(world.supply);
  w.typedArray(world.chunkRevision);

  // Entities
  const alloc = e.allocatorState();
  w.typedArray(alloc);
  w.typedArray(e.freeList());
  const eCols = e.hashColumns();
  w.u16(eCols.length);
  for (let i = 0; i < eCols.length; i++) w.typedArray(eCols[i]);
  // Not hashed, but a unit that is held this tick is compared with its distance from an earlier one.
  w.typedArray(sim.sepGrid.tickDist.subarray(0, e.highWater));

  // Players
  const pCols = sim.players.hashColumns();
  w.u16(pCols.length);
  for (let i = 0; i < pCols.length; i++) w.typedArray(pCols[i]);

  // Sockets
  w.typedArray(sim.sockets.subarray(0, e.highWater * SLOTS_PER_HUB));

  // Pads / nodes / control points / holdSince
  w.typedArray(sim.padX);
  w.typedArray(sim.padY);
  w.typedArray(sim.padHub);
  w.typedArray(sim.nodeX);
  w.typedArray(sim.nodeY);
  w.typedArray(sim.nodeLeft);
  w.typedArray(sim.nodeUser);
  w.typedArray(sim.cpX);
  w.typedArray(sim.cpY);
  w.typedArray(sim.cpR);
  w.typedArray(sim.cpOwner);
  w.typedArray(sim.cpCapTeam);
  w.typedArray(sim.cpProgress);
  w.typedArray(sim.holdSince);

  // Pending power/disaster effects
  w.i32(sim.peCount);
  w.typedArray(sim.peTick.subarray(0, sim.peCount));
  w.typedArray(sim.pePlayer.subarray(0, sim.peCount));
  w.typedArray(sim.pePower.subarray(0, sim.peCount));
  w.typedArray(sim.peEffect.subarray(0, sim.peCount));
  w.typedArray(sim.peCoords.subarray(0, sim.peCount * 4));
  w.typedArray(sim.peStep.subarray(0, sim.peCount));
  w.typedArray(sim.peData.subarray(0, sim.peCount));

  // Shots in flight
  w.i32(sim.shots.count);
  for (const { data } of sim.shots.columns()) w.typedArray(data.subarray(0, sim.shots.count));

  // Reverts
  w.u32(sim.reverts.length);
  for (let i = 0; i < sim.reverts.length; i++) {
    const r = sim.reverts[i];
    w.i32(r.tick);
    w.typedArray(r.cells);
    w.typedArray(r.old);
  }

  // Outcome
  if (sim.outcome) {
    w.u8(1);
    w.i32(sim.outcome.winnerTeam);
    w.ascii(sim.outcome.reason);
    w.u32(sim.outcome.tick);
  } else {
    w.u8(0);
  }

  // Disasters state
  const ds = sim.disasters;
  w.i32(ds.mode);
  w.i32(ds.phase);
  w.i32(ds.activeIndex);
  w.i32(ds.phaseUntil);
  w.i32(ds.nextTick);
  w.i32(ds.cx);
  w.i32(ds.cy);
  w.i32(ds.cx2);
  w.i32(ds.cy2);
  w.ascii(ds.biome);

  // Pathing state
  const pd = sim.pathing.captureSnapshotData(e.highWater);
  w.typedArray(pd.lastRev);
  w.typedArray(pd.pathRev);
  w.typedArray(pd.graphEpochs);
  w.typedArray(pd.dGoal);
  w.typedArray(pd.dClass);
  w.typedArray(pd.dRouteVer);
  w.typedArray(pd.dGraphEpoch);
  w.typedArray(pd.dLastUsed);
  w.typedArray(pd.dUrgentTick);
  w.typedArray(pd.unitDest);
  w.typedArray(pd.cacheKeyDest);
  w.typedArray(pd.cacheKeyChunk);
  w.typedArray(pd.cacheRev);
  w.typedArray(pd.cacheRouteVer);
  w.typedArray(pd.cacheLastUsed);
  w.typedArray(pd.cacheSum);
  w.u32(pd.cacheSlots.length);
  for (let i = 0; i < pd.cacheSlots.length; i++) {
    w.u32(pd.cacheSlots[i].slot);
    w.bytes(pd.cacheSlots[i].dir);
  }
  w.typedArray(pd.routeReqIds);
  w.typedArray(pd.routeReqCounts);
  w.typedArray(pd.fieldReqKeys);
  w.typedArray(pd.fieldReqCounts);
  w.typedArray(pd.pendingKeys.cells);
  w.typedArray(pd.pendingKeys.keys);
  for (const diff of pd.graphKeys) {
    w.typedArray(diff.cells);
    w.typedArray(diff.keys);
  }
  w.u16(pd.routeSeeds.length);
  for (const r of pd.routeSeeds) {
    w.u16(r.dest);
    w.typedArray(r.seeds);
  }

  // Fog of war (empty when off)
  w.typedArray(sim.vis.visible);
  w.typedArray(sim.vis.explored);
  w.u32(sim.vis.reveals.length);
  for (const r of sim.vis.reveals) {
    w.i32(r.until);
    w.u8(r.team);
    w.typedArray(r.cells);
  }

  // 4 RNG streams (4 x i32 each)
  const rngs = sim.getRngStates();
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) w.i32(rngs[i][j]);
  }

  return w.finish();
}

/**
 * Deserializes an `FLS1` binary snapshot back into a live `Sim` and verifies that its
 * recomputed `stateHash()` matches the checksum recorded in the header.
 */
export function deserializeSimState(bytes: Uint8Array, content?: GameContent): Sim {
  const r = new ByteReader(bytes);
  for (let i = 0; i < MAGIC_BYTES.length; i++) {
    if (r.u8() !== MAGIC_BYTES[i]) throw new Error("invalid state snapshot magic (expected FLS1)");
  }
  const formatVersion = r.u16();
  if (formatVersion !== STATE_SNAPSHOT_FORMAT_VERSION) {
    throw new Error(`unsupported state snapshot formatVersion ${formatVersion}`);
  }
  const simVersion = r.u16();
  const savedHash = r.u32();
  const tick = r.u32();

  const seed = r.u32();
  const width = r.u16();
  const height = r.u16();
  const players = r.u8();
  const startingSupply = r.i32();
  const chargeTerraform = r.u8() !== 0;
  const allowUnitlessTerraform = r.u8() !== 0;
  const fog = r.u8() !== 0;
  if (players < 1 || players > MAX_PLAYERS) throw new Error(`invalid snapshot player count ${players}`);
  const teams: number[] = [];
  for (let p = 0; p < players; p++) teams.push(r.u8());
  const maxTicks = r.u32();
  const disastersMode = r.u8();
  const mode = r.ascii();
  const biome = r.ascii();

  // World arrays
  const heights = r.readU8();
  const baseHeights = r.readU8();
  const terrain = r.readU8();
  const flags = r.readU8();
  const anchor = r.readU8();
  const supply = r.readI32();
  const chunkRevision = r.readU32();

  // Entities
  const alloc = r.readI32();
  const freeList = r.readU16();
  const eColCount = r.u16();
  const eColBytes: Uint8Array[] = [];
  for (let i = 0; i < eColCount; i++) eColBytes.push(r.bytes());
  const tickDist = r.readI32();

  // Players
  const pColCount = r.u16();
  const pColBytes: Uint8Array[] = [];
  for (let i = 0; i < pColCount; i++) pColBytes.push(r.bytes());

  // Sockets
  const socketsBytes = r.bytes();

  // Pads / nodes / control points / holdSince
  const padX = r.readI16();
  const padY = r.readI16();
  const padHub = r.readU16();
  const nodeX = r.readI16();
  const nodeY = r.readI16();
  const nodeLeft = r.readI32();
  const nodeUser = r.readU16();
  const cpX = r.readI32();
  const cpY = r.readI32();
  const cpR = r.readI32();
  const cpOwner = r.readU8();
  const cpCapTeam = r.readU8();
  const cpProgress = r.readI32();
  const holdSince = r.readI32();

  // Pending effects
  const peCount = r.i32();
  if (peCount < 0 || peCount > MAX_PENDING_EFFECTS) throw new Error(`invalid snapshot peCount ${peCount}`);
  const peTick = r.readI32();
  const pePlayer = r.readU8();
  const pePower = r.readI16();
  const peEffect = r.readI16();
  const peCoords = r.readI16();
  const peStep = r.readU16();
  const peData = r.readI32();

  // Shots in flight
  const shotCount = r.i32();
  if (shotCount < 0 || shotCount > MAX_PROJECTILES) throw new Error(`invalid snapshot shot count ${shotCount}`);
  // The column list says how many there are and how wide each is.
  const shotCols = new ProjectilePool().columns().map(() => r.bytes());

  // Reverts
  const revertCount = r.u32();
  const reverts: { tick: number; cells: Int32Array; old: Uint8Array }[] = [];
  for (let i = 0; i < revertCount; i++) {
    const rTick = r.i32();
    const cells = r.readI32();
    const old = r.readU8();
    reverts.push({ tick: rTick, cells, old });
  }

  // Outcome
  const hasOutcome = r.u8() !== 0;
  const outcome = hasOutcome
    ? {
        winnerTeam: r.i32(),
        reason: r.ascii() as "elimination" | "control" | "timeout",
        tick: r.u32(),
      }
    : null;

  // Disasters
  const dsMode = r.i32();
  const dsPhase = r.i32();
  const dsActiveIndex = r.i32();
  const dsPhaseUntil = r.i32();
  const dsNextTick = r.i32();
  const dsCx = r.i32();
  const dsCy = r.i32();
  const dsCx2 = r.i32();
  const dsCy2 = r.i32();
  const dsBiome = r.ascii();

  // Pathing
  const lastRev = r.readU32();
  const pathRev = r.readU32();
  const graphEpochs = r.readU32();
  const dGoal = r.readI32();
  const dClass = r.readU8();
  const dRouteVer = r.readU32();
  const dGraphEpoch = r.readU32();
  const dLastUsed = r.readI32();
  const dUrgentTick = r.readI32();
  const unitDest = r.readU16();
  const cacheKeyDest = r.readU16();
  const cacheKeyChunk = r.readU16();
  const cacheRev = r.readU32();
  const cacheRouteVer = r.readU32();
  const cacheLastUsed = r.readI32();
  const cacheSum = r.readU32();
  const cacheSlotCount = r.u32();
  const cacheSlots: { slot: number; dir: Uint8Array }[] = [];
  for (let i = 0; i < cacheSlotCount; i++) {
    const slot = r.u32();
    const dir = r.bytes();
    cacheSlots.push({ slot, dir });
  }
  const routeReqIds = r.readI32();
  const routeReqCounts = r.readU16();
  const fieldReqKeys = r.readI32();
  const fieldReqCounts = r.readU16();
  const pendingKeys = { cells: r.readI32(), keys: r.readU16() };
  const graphKeys = Array.from({ length: MOVE_CLASS_COUNT }, () => ({ cells: r.readI32(), keys: r.readU16() }));
  const routeSeedCount = r.u16();
  if (routeSeedCount > MAX_DESTS) throw new Error(`invalid snapshot route seed count ${routeSeedCount}`);
  const routeSeeds: { dest: number; seeds: Uint32Array }[] = [];
  for (let i = 0; i < routeSeedCount; i++) routeSeeds.push({ dest: r.u16(), seeds: r.readU32() });

  // Fog of war
  const fogVisible = r.readU32();
  const fogExplored = r.readU32();
  const revealCount = r.u32();
  const reveals: { until: number; team: number; cells: Int32Array }[] = [];
  for (let i = 0; i < revealCount; i++) reveals.push({ until: r.i32(), team: r.u8(), cells: r.readI32() });

  // RNG states
  const rngStates: [number, number, number, number][] = [];
  for (let i = 0; i < 4; i++) {
    rngStates.push([r.i32(), r.i32(), r.i32(), r.i32()]);
  }

  // Construct clean Sim with matching dimensions and pad/node/cp array lengths.
  const dummyMap: SimMap = {
    width,
    height,
    heights,
    terrain,
    flags,
    starts: Array.from({ length: players }, () => ({ x: 0, y: 0 })),
    pads: Array.from({ length: padX.length }, (_, i) => ({ x: padX[i], y: padY[i] })),
    nodes: Array.from({ length: nodeX.length }, (_, i) => ({ x: nodeX[i], y: nodeY[i], supply: 1 })),
    controlPoints: Array.from({ length: cpX.length }, () => ({ x: 0, y: 0, radius: 1 })),
  };
  const sim = new Sim({
    seed,
    map: dummyMap,
    players: teams.map((team) => ({ team })),
    fog,
    startingSupply,
    chargeTerraform,
    mode,
    maxTicks,
    allowUnitlessTerraform,
    disasters: disasterModeName(disastersMode),
    biome,
    content,
  });

  if (simVersion !== sim.version) {
    throw new Error(`state snapshot SIM_VERSION mismatch: got ${simVersion}, expected ${sim.version}`);
  }

  sim.tick = tick;
  sim.world.heights.set(heights);
  sim.world.baseHeights.set(baseHeights);
  sim.world.terrain.set(terrain);
  sim.world.flags.set(flags);
  sim.world.anchor.set(anchor);
  sim.world.supply.set(supply);
  sim.world.chunkRevision.set(chunkRevision);
  sim.world.regions.rebuildAll();

  // Restore entities
  const e = sim.world.entities;
  if (alloc.length !== 4) throw new Error("invalid snapshot allocator state");
  e.restoreAllocator(alloc[0], alloc[1], alloc[2], alloc[3], freeList);
  const eCols = e.hashColumns() as TypedArrayView[];
  if (eColCount !== eCols.length) {
    throw new Error(`state snapshot entity column count mismatch: got ${eColCount}, expected ${eCols.length}`);
  }
  for (let i = 0; i < eCols.length; i++) {
    const src = eColBytes[i];
    const dst = eCols[i];
    if (src.byteLength !== dst.byteLength) {
      throw new Error(`state snapshot entity column ${i} length mismatch: ${src.byteLength} != ${dst.byteLength}`);
    }
    new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength).set(src);
  }

  if (tickDist.length !== e.highWater) throw new Error("state snapshot goal distance length mismatch");
  sim.sepGrid.tickDist.fill(0);
  sim.sepGrid.tickDist.set(tickDist);

  // Restore players
  const pCols = sim.players.hashColumns() as TypedArrayView[];
  if (pColCount !== pCols.length) {
    throw new Error(`state snapshot player column count mismatch: got ${pColCount}, expected ${pCols.length}`);
  }
  for (let i = 0; i < pCols.length; i++) {
    const src = pColBytes[i];
    const dst = pCols[i];
    if (src.byteLength !== dst.byteLength) {
      throw new Error(`state snapshot player column ${i} length mismatch: ${src.byteLength} != ${dst.byteLength}`);
    }
    new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength).set(src);
  }

  // Restore sockets
  sim.sockets.fill(NO_ENTITY);
  const sockTarget = new Uint8Array(sim.sockets.buffer, sim.sockets.byteOffset, e.highWater * SLOTS_PER_HUB * 2);
  if (socketsBytes.byteLength !== sockTarget.byteLength) {
    throw new Error("state snapshot sockets length mismatch");
  }
  sockTarget.set(socketsBytes);

  // Restore pads / nodes / CPs
  sim.padX.set(padX);
  sim.padY.set(padY);
  sim.padHub.set(padHub);
  sim.nodeX.set(nodeX);
  sim.nodeY.set(nodeY);
  sim.nodeLeft.set(nodeLeft);
  sim.nodeUser.set(nodeUser);
  sim.cpX.set(cpX);
  sim.cpY.set(cpY);
  sim.cpR.set(cpR);
  sim.cpOwner.set(cpOwner);
  sim.cpCapTeam.set(cpCapTeam);
  sim.cpProgress.set(cpProgress);
  sim.holdSince.set(holdSince);

  // Restore pending effects
  sim.peCount = peCount;
  sim.peTick.set(peTick);
  sim.pePlayer.set(pePlayer);
  sim.pePower.set(pePower);
  sim.peEffect.set(peEffect);
  sim.peCoords.set(peCoords);
  sim.peStep.set(peStep);
  sim.peData.set(peData);

  // Restore shots
  sim.shots.count = shotCount;
  const shotTargets = sim.shots.columns();
  for (let i = 0; i < shotTargets.length; i++) {
    const { name, data } = shotTargets[i];
    if (shotCols[i].byteLength !== shotCount * data.BYTES_PER_ELEMENT) {
      throw new Error(`state snapshot shot column ${name} length mismatch`);
    }
    new Uint8Array(data.buffer, data.byteOffset, shotCols[i].byteLength).set(shotCols[i]);
  }

  // Restore reverts
  sim.reverts.length = 0;
  for (let i = 0; i < reverts.length; i++) sim.reverts.push(reverts[i]);

  // Restore outcome
  sim.outcome = outcome;

  // Restore disasters
  sim.disasters.mode = dsMode;
  sim.disasters.phase = dsPhase;
  sim.disasters.activeIndex = dsActiveIndex;
  sim.disasters.phaseUntil = dsPhaseUntil;
  sim.disasters.nextTick = dsNextTick;
  sim.disasters.cx = dsCx;
  sim.disasters.cy = dsCy;
  sim.disasters.cx2 = dsCx2;
  sim.disasters.cy2 = dsCy2;
  sim.disasters.biome = dsBiome;

  // Restore pathing
  const pd: PathingSnapshotData = {
    lastRev,
    pathRev,
    graphEpochs,
    dGoal,
    dClass,
    dRouteVer,
    dGraphEpoch,
    dLastUsed,
    dUrgentTick,
    unitDest,
    cacheKeyDest,
    cacheKeyChunk,
    cacheRev,
    cacheRouteVer,
    cacheLastUsed,
    cacheSum,
    cacheSlots,
    routeReqIds,
    routeReqCounts,
    fieldReqKeys,
    fieldReqCounts,
    pendingKeys,
    graphKeys,
    routeSeeds,
  };
  sim.pathing.restoreSnapshotData(pd, tick);

  // Restore fog of war
  if (fogVisible.length !== sim.vis.visible.length || fogExplored.length !== sim.vis.explored.length) {
    throw new Error("state snapshot fog bitset length mismatch");
  }
  sim.vis.visible.set(fogVisible);
  sim.vis.explored.set(fogExplored);
  sim.vis.reveals.length = 0;
  sim.vis.reveals.push(...reveals);

  // Restore PRNG streams
  sim.restoreRngStates(rngStates);

  // Verify checksum
  const restoredHash = sim.stateHash();
  if (restoredHash !== savedHash) {
    throw new Error(
      `state snapshot hash mismatch after restore: got 0x${restoredHash.toString(16)}, expected 0x${savedHash.toString(16)}`,
    );
  }
  return sim;
}
