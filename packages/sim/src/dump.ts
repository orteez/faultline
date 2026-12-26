/**
 * Read-only state dump and section-level diff for desync diagnosis (ADR-0021).
 *
 * `dumpState(sim)` snapshots every piece of state hashed by `Sim.stateHash()` in the exact same
 * order, so `hashDump(dumpState(sim)) === sim.stateHash()` bit-for-bit. It allocates and is never
 * called during a tick.
 */
import { SIM_VERSION, SLOTS_PER_HUB } from "./constants.ts";
import { FNV_OFFSET, fnv1aBytes, fnv1aInt } from "./hash.ts";
import type { Sim } from "./sim.ts";

export interface DumpSection {
  name: string;
  kind: "int" | "view";
  value?: number;
  bytes?: Uint8Array;
  width?: number;
  signed?: boolean;
}

export interface StateDump {
  tick: number;
  simVersion: number;
  sections: DumpSection[];
}

export interface FieldDiff {
  index: number;
  a: number;
  b: number;
}

export interface SectionDiff {
  name: string;
  totalDiffs: number;
  diffs: FieldDiff[];
  lengthA?: number;
  lengthB?: number;
}

export interface DumpDiff {
  tickA: number;
  tickB: number;
  hashA: number;
  hashB: number;
  sections: SectionDiff[];
}

type DumpTypedArray = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array;

interface RngLike {
  getState(): readonly number[];
}

/** Read-only view of private fields that participate in Sim.stateHash() / Pathing.hashInto(). */
interface SimInternals {
  readonly rng: RngLike;
}

interface PathingInternals {
  readonly routeReqN: number;
  readonly routeReqList: Int32Array;
  readonly routeReqCount: Uint16Array;
  readonly fieldReqN: number;
  readonly fieldReqList: Int32Array;
  readonly fieldReqCount: Uint16Array;
}

const EMPTY_BYTES = new Uint8Array(0);

function intSection(name: string, value: number): DumpSection {
  return { name, kind: "int", value };
}

function viewSection(name: string, view: DumpTypedArray): DumpSection {
  const signed = view instanceof Int8Array || view instanceof Int16Array || view instanceof Int32Array;
  const width = view.BYTES_PER_ELEMENT;
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
  return { name, kind: "view", bytes, width, signed };
}

function elementCount(s: DumpSection): number {
  if (s.kind === "int") return 1;
  const bytes = s.bytes ?? EMPTY_BYTES;
  const width = s.width ?? 1;
  return Math.floor(bytes.byteLength / width);
}

function readElement(dv: DataView, index: number, width: number, signed: boolean): number {
  if (width === 1) return signed ? dv.getInt8(index) : dv.getUint8(index);
  if (width === 2) return signed ? dv.getInt16(index * 2, true) : dv.getUint16(index * 2, true);
  if (width === 4) return signed ? dv.getInt32(index * 4, true) : dv.getUint32(index * 4, true);
  return dv.getUint8(index);
}

/** Captures a detached, read-only snapshot of every piece of deterministic state in `sim`. */
export function dumpState(sim: Sim): StateDump {
  const w = sim.world;
  const e = w.entities;
  const p = sim.players;
  const pathing = sim.pathing;
  const pInt = pathing as unknown as PathingInternals;
  const simInt = sim as unknown as SimInternals;
  const n = e.highWater;
  const sections: DumpSection[] = [];

  sections.push(intSection("simVersion", SIM_VERSION));
  sections.push(intSection("tick", sim.tick));
  sections.push(viewSection("world.heights", w.heights));
  sections.push(viewSection("world.terrain", w.terrain));
  sections.push(viewSection("world.flags", w.flags));
  sections.push(viewSection("world.anchor", w.anchor));
  sections.push(viewSection("world.supply", w.supply));
  sections.push(viewSection("entities.allocatorState", e.allocatorState()));
  sections.push(viewSection("entities.freeList", e.freeList()));

  const entityColNames: readonly string[] = [
    "entities.alive",
    "entities.gen",
    "entities.type",
    "entities.owner",
    "entities.hp",
    "entities.posX",
    "entities.posY",
    "entities.targetX",
    "entities.targetY",
    "entities.moving",
    "entities.speed",
    "entities.def",
    "entities.team",
    "entities.maxHp",
    "entities.order",
    "entities.target",
    "entities.targetGen",
    "entities.cooldown",
    "entities.engaged",
    "entities.stuck",
    "entities.buildLeft",
    "entities.parent",
    "entities.slot",
    "entities.node",
    "entities.prodLen",
    "entities.prodProgress",
    "entities.expire",
    "entities.lastHit",
    "entities.jobX",
    "entities.jobY",
    "entities.jobDelta",
    "entities.jobRadius",
    "entities.jobProgress",
    "entities.xp",
    "entities.vetRank",
    "entities.burrowed",
    "entities.stillTicks",
    "entities.linkEntity",
    "entities.ageTicks",
    "entities.seenX",
    "entities.seenY",
    "entities.prodQueue",
    "entities.statusUntil",
    "entities.statusMag",
  ];
  const entityCols = e.hashColumns() as DumpTypedArray[];
  for (let i = 0; i < entityCols.length; i++) {
    sections.push(viewSection(entityColNames[i] ?? `entities.col${i}`, entityCols[i]));
  }

  const playerColNames: readonly string[] = [
    "players.team",
    "players.leader",
    "players.faction",
    "players.tier",
    "players.upgradeLeft",
    "players.power",
    "players.popUsed",
    "players.popCap",
    "players.hubs",
    "players.structures",
    "players.lpRateBonusPct",
    "players.ce",
    "players.lp",
    "players.lpTime",
    "players.lpKill",
    "players.lpCp",
    "players.cooldownUntil",
    "players.eliminated",
    "players.aiControlled",
  ];
  const playerCols = p.hashColumns() as DumpTypedArray[];
  for (let i = 0; i < playerCols.length; i++) {
    sections.push(viewSection(playerColNames[i] ?? `players.col${i}`, playerCols[i]));
  }

  sections.push(viewSection("sockets", sim.sockets.subarray(0, n * SLOTS_PER_HUB)));
  sections.push(viewSection("padHub", sim.padHub));
  sections.push(viewSection("nodeLeft", sim.nodeLeft));
  sections.push(viewSection("nodeUser", sim.nodeUser));
  sections.push(viewSection("cpOwner", sim.cpOwner));
  sections.push(viewSection("cpCapTeam", sim.cpCapTeam));
  sections.push(viewSection("cpProgress", sim.cpProgress));
  sections.push(viewSection("holdSince", sim.holdSince));

  sections.push(intSection("peCount", sim.peCount));
  sections.push(viewSection("peTick", sim.peTick.subarray(0, sim.peCount)));
  sections.push(viewSection("pePlayer", sim.pePlayer.subarray(0, sim.peCount)));
  sections.push(viewSection("pePower", sim.pePower.subarray(0, sim.peCount)));
  sections.push(viewSection("peEffect", sim.peEffect.subarray(0, sim.peCount)));
  sections.push(viewSection("peCoords", sim.peCoords.subarray(0, sim.peCount * 4)));
  sections.push(viewSection("peStep", sim.peStep.subarray(0, sim.peCount)));
  sections.push(viewSection("peData", sim.peData.subarray(0, sim.peCount)));

  for (let i = 0; i < sim.reverts.length; i++) {
    const r = sim.reverts[i];
    sections.push(intSection(`reverts[${i}].tick`, r.tick));
    sections.push(viewSection(`reverts[${i}].cells`, r.cells));
  }

  sections.push(intSection("shots.count", sim.shots.count));
  for (const { name, data } of sim.shots.columns())
    sections.push(viewSection(`shots.${name}`, data.subarray(0, sim.shots.count)));

  // pathing.hashInto(h, e.highWater)
  sections.push(viewSection("pathing.lastRev", pathing.lastRev));
  sections.push(viewSection("pathing.pathRev", pathing.pathRev));
  for (let i = 0; i < pathing.graphs.length; i++) {
    const g = pathing.graphs[i];
    sections.push(intSection(`pathing.graphs[${i}].epoch`, g ? g.epoch : 0));
  }
  sections.push(viewSection("pathing.dGoal", pathing.dGoal));
  sections.push(viewSection("pathing.dClass", pathing.dClass));
  sections.push(viewSection("pathing.dRouteVer", pathing.dRouteVer));
  sections.push(viewSection("pathing.dGraphEpoch", pathing.dGraphEpoch));
  sections.push(viewSection("pathing.dLastUsed", pathing.dLastUsed));
  sections.push(viewSection("pathing.dUrgentTick", pathing.dUrgentTick));
  sections.push(viewSection("pathing.unitDest", pathing.unitDest.subarray(0, n)));

  const cacheColNames: readonly string[] = [
    "pathing.cache.keyDest",
    "pathing.cache.keyChunk",
    "pathing.cache.rev",
    "pathing.cache.routeVer",
    "pathing.cache.lastUsed",
    "pathing.cache.sum",
  ];
  const cacheCols = pathing.cache.hashColumns() as DumpTypedArray[];
  for (let i = 0; i < cacheCols.length; i++) {
    sections.push(viewSection(cacheColNames[i] ?? `pathing.cache.col${i}`, cacheCols[i]));
  }

  sections.push(intSection("pathing.routeReqN", pInt.routeReqN));
  for (let i = 0; i < pInt.routeReqN; i++) {
    const id = pInt.routeReqList[i];
    sections.push(intSection(`pathing.routeReq[${i}].id`, id));
    sections.push(intSection(`pathing.routeReq[${i}].count`, pInt.routeReqCount[id]));
  }
  sections.push(intSection("pathing.fieldReqN", pInt.fieldReqN));
  for (let i = 0; i < pInt.fieldReqN; i++) {
    const key = pInt.fieldReqList[i];
    sections.push(intSection(`pathing.fieldReq[${i}].key`, key));
    sections.push(intSection(`pathing.fieldReq[${i}].count`, pInt.fieldReqCount[key]));
  }

  sections.push(intSection("outcome.winnerTeam", sim.outcome ? sim.outcome.winnerTeam + 1 : 0));

  sections.push(intSection("disasters.mode", sim.disasters.mode));
  sections.push(intSection("disasters.phase", sim.disasters.phase));
  sections.push(intSection("disasters.activeIndex", sim.disasters.activeIndex));
  sections.push(intSection("disasters.phaseUntil", sim.disasters.phaseUntil));
  sections.push(intSection("disasters.nextTick", sim.disasters.nextTick));
  sections.push(intSection("disasters.cx", sim.disasters.cx));
  sections.push(intSection("disasters.cy", sim.disasters.cy));
  sections.push(intSection("disasters.cx2", sim.disasters.cx2));
  sections.push(intSection("disasters.cy2", sim.disasters.cy2));

  sections.push(viewSection("fog.visible", sim.vis.visible));
  sections.push(viewSection("fog.explored", sim.vis.explored));
  for (let i = 0; i < sim.vis.reveals.length; i++) {
    const r = sim.vis.reveals[i];
    sections.push(intSection(`fog.reveals[${i}].until`, r.until));
    sections.push(intSection(`fog.reveals[${i}].team`, r.team));
    sections.push(viewSection(`fog.reveals[${i}].cells`, r.cells));
  }

  const rngStreams: readonly { readonly name: string; readonly rng: RngLike }[] = [
    { name: "rng", rng: simInt.rng },
    { name: "rngs.map", rng: sim.rngs.map },
    { name: "rngs.disasters", rng: sim.rngs.disasters },
    { name: "rngs.combat", rng: sim.rngs.combat },
  ];
  for (let i = 0; i < rngStreams.length; i++) {
    const stream = rngStreams[i];
    const st = stream.rng.getState();
    for (let j = 0; j < st.length; j++) {
      sections.push(intSection(`${stream.name}[${j}]`, st[j]));
    }
  }

  return { tick: sim.tick, simVersion: SIM_VERSION, sections };
}

/** Computes FNV-1a 32 purely from `dump.sections`; equals `sim.stateHash()` for a fresh dump. */
export function hashDump(dump: StateDump): number {
  let h = FNV_OFFSET;
  for (let i = 0; i < dump.sections.length; i++) {
    const s = dump.sections[i];
    if (s.kind === "int") {
      h = fnv1aInt(s.value ?? 0, h);
    } else {
      h = fnv1aBytes(s.bytes ?? EMPTY_BYTES, h);
    }
  }
  return h >>> 0;
}

/** Diffs two state dumps section-by-section and element-by-element (capped per section). */
export function diffDumps(a: StateDump, b: StateDump, maxPerSection = 16): DumpDiff {
  const cap = Math.max(0, maxPerSection);
  const byNameB = new Map<string, DumpSection>();
  for (let i = 0; i < b.sections.length; i++) {
    byNameB.set(b.sections[i].name, b.sections[i]);
  }
  const seen = new Set<string>();
  const sections: SectionDiff[] = [];

  for (let i = 0; i < a.sections.length; i++) {
    const sa = a.sections[i];
    seen.add(sa.name);
    const sb = byNameB.get(sa.name);
    if (!sb) {
      const lenA = elementCount(sa);
      sections.push({ name: sa.name, totalDiffs: lenA, diffs: [], lengthA: lenA, lengthB: 0 });
      continue;
    }
    const d = diffSection(sa, sb, cap);
    if (d !== null) sections.push(d);
  }

  for (let i = 0; i < b.sections.length; i++) {
    const sb = b.sections[i];
    if (seen.has(sb.name)) continue;
    const lenB = elementCount(sb);
    sections.push({ name: sb.name, totalDiffs: lenB, diffs: [], lengthA: 0, lengthB: lenB });
  }

  return {
    tickA: a.tick,
    tickB: b.tick,
    hashA: hashDump(a),
    hashB: hashDump(b),
    sections,
  };
}

function diffSection(sa: DumpSection, sb: DumpSection, cap: number): SectionDiff | null {
  if (sa.kind !== sb.kind) {
    return { name: sa.name, totalDiffs: 1, diffs: [], lengthA: elementCount(sa), lengthB: elementCount(sb) };
  }
  if (sa.kind === "int") {
    const va = sa.value ?? 0;
    const vb = sb.value ?? 0;
    if ((va | 0) === (vb | 0)) return null;
    const diffs: FieldDiff[] = cap > 0 ? [{ index: 0, a: va, b: vb }] : [];
    return { name: sa.name, totalDiffs: 1, diffs };
  }

  const bytesA = sa.bytes ?? EMPTY_BYTES;
  const bytesB = sb.bytes ?? EMPTY_BYTES;
  const sameLayout = (sa.width ?? 1) === (sb.width ?? 1) && (sa.signed ?? false) === (sb.signed ?? false);
  const width = sameLayout ? (sa.width ?? 1) : 1;
  const signed = sameLayout ? (sa.signed ?? false) : false;
  const lenA = Math.floor(bytesA.byteLength / width);
  const lenB = Math.floor(bytesB.byteLength / width);
  const common = Math.min(lenA, lenB);
  const dvA = new DataView(bytesA.buffer, bytesA.byteOffset, bytesA.byteLength);
  const dvB = new DataView(bytesB.buffer, bytesB.byteOffset, bytesB.byteLength);

  let totalDiffs = 0;
  const diffs: FieldDiff[] = [];
  for (let i = 0; i < common; i++) {
    const va = readElement(dvA, i, width, signed);
    const vb = readElement(dvB, i, width, signed);
    if (va !== vb) {
      totalDiffs++;
      if (diffs.length < cap) diffs.push({ index: i, a: va, b: vb });
    }
  }
  if (lenA !== lenB) totalDiffs += Math.abs(lenA - lenB);
  if (totalDiffs === 0) return null;

  const out: SectionDiff = { name: sa.name, totalDiffs, diffs };
  if (lenA !== lenB) {
    out.lengthA = lenA;
    out.lengthB = lenB;
  }
  return out;
}
