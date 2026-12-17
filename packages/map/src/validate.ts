/**
 * Map validator. Issue codes are stable API (the editor, CI and the publish pipeline key on
 * them); add new codes, never rename existing ones.
 *
 * Errors block saving as "ranked" and block publishing; warnings are advisory.
 */
import { isValidMapSize } from "./create.ts";
import { fairness } from "./fairness.ts";
import { bfsDistances, discCells, dist2, idx, inBounds } from "./grid.ts";
import { symmetryCellMismatches, symmetryOrder, symmetryRequiresSquare, transformPos } from "./symmetry.ts";
import {
  type Biome,
  CellFlag,
  type CellPos,
  type DisasterId,
  type FaultlineMap,
  MAP_CHUNK,
  MAP_FORMAT_VERSION,
  MAP_MAX_HEIGHT,
  MAP_MAX_SIZE,
  MAP_MIN_SIZE,
  type MapIssue,
  type MapObject,
  type PropKind,
  type Symmetry,
  TerrainType,
} from "./types.ts";

/** Every issue code validateMap can emit. */
export const IssueCode = {
  FormatVersion: "FORMAT_VERSION",
  SizeInvalid: "SIZE_INVALID",
  GridLength: "GRID_LENGTH",
  HeightRange: "HEIGHT_OUT_OF_RANGE",
  TerrainInvalid: "TERRAIN_INVALID",
  FlagInvalid: "FLAG_INVALID",
  FootprintSaved: "FOOTPRINT_FLAG_SAVED",
  MetaId: "META_ID_INVALID",
  MetaName: "META_NAME_EMPTY",
  MetaBiome: "META_BIOME_INVALID",
  MetaPlayers: "META_PLAYERS_INVALID",
  MetaTeams: "META_TEAMS_INVALID",
  MetaSymmetry: "META_SYMMETRY_INVALID",
  DisasterUnknown: "DISASTER_UNKNOWN",
  DisasterPoolEmpty: "DISASTER_POOL_EMPTY",
  ObjectIdEmpty: "OBJECT_ID_EMPTY",
  ObjectIdDuplicate: "OBJECT_ID_DUPLICATE",
  ObjectKind: "OBJECT_KIND_INVALID",
  ObjectOutOfBounds: "OBJECT_OUT_OF_BOUNDS",
  ObjectField: "OBJECT_FIELD_INVALID",
  ObjectOnWater: "OBJECT_ON_WATER",
  ObjectOnBlocked: "OBJECT_ON_BLOCKED",
  ObjectUnreachable: "OBJECT_UNREACHABLE",
  HubMissing: "HUB_MISSING",
  HubDuplicateSlot: "HUB_DUPLICATE_SLOT",
  HubSlotInvalid: "HUB_SLOT_INVALID",
  HubTeamInvalid: "HUB_TEAM_INVALID",
  TeamsUnbalanced: "TEAMS_UNBALANCED",
  HubPadUneven: "HUB_PAD_UNEVEN",
  HubUnreachable: "HUB_UNREACHABLE",
  BedrockLaneMissing: "BEDROCK_LANE_MISSING",
  ControlPointCount: "CONTROL_POINT_COUNT",
  DisasterZoneNearHub: "DISASTER_ZONE_NEAR_HUB",
  DisasterNotInPool: "DISASTER_NOT_IN_POOL",
  SymmetryNeedsSquare: "SYMMETRY_NEEDS_SQUARE",
  SymmetryPlayers: "SYMMETRY_PLAYER_MISMATCH",
  SymmetryCells: "SYMMETRY_CELL_MISMATCH",
  SymmetryObjects: "SYMMETRY_OBJECT_MISMATCH",
  FairnessLow: "FAIRNESS_LOW",
} as const;
export type IssueCode = (typeof IssueCode)[keyof typeof IssueCode];

export const BIOMES: readonly Biome[] = ["canyon", "crystal-marsh", "snow-ridge", "overgrown-city"];
export const DISASTERS: readonly DisasterId[] = ["flash_flood", "earthquake", "volcano", "meteor_shower", "storm"];
export const SYMMETRIES: readonly Symmetry[] = ["none", "mirror-x", "mirror-y", "mirror-diag", "rot-180", "rot-90"];
export const PROP_KINDS: readonly PropKind[] = ["rock", "tree", "bridge", "ruin", "wall", "crystal_rock"];
const OBJECT_KINDS = ["startHub", "expansionPad", "resourceNode", "controlPoint", "prop", "disasterZone"];

/** Hub pad radius (cells) that must be flat; also where the bedrock lane must start. */
export const HUB_PAD_RADIUS = 5;
/** GDD: no disaster lands within 20 m of a main base hub → 10 cells. */
export const DISASTER_HUB_CLEARANCE = 10;
/** Control points the "hold 3 of 5" win condition expects. */
export const EXPECTED_CONTROL_POINTS = 5;
/** Minimum fairness score for maps tagged "ranked". */
export const RANKED_FAIRNESS = 0.95;

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LANE_SEARCH_RADIUS = HUB_PAD_RADIUS + 3;

function isInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n);
}

export interface ValidateOptions {
  /** Skip the fairness report (it runs a BFS per hub). Default false. */
  skipFairness?: boolean;
}

/** Runs every check and returns issues in a deterministic order (errors and warnings mixed, by check). */
export function validateMap(m: FaultlineMap, opts: ValidateOptions = {}): MapIssue[] {
  const issues: MapIssue[] = [];
  const err = (code: IssueCode, message: string, extra: Partial<MapIssue> = {}): void => {
    issues.push({ severity: "error", code, message, ...extra });
  };
  const warn = (code: IssueCode, message: string, extra: Partial<MapIssue> = {}): void => {
    issues.push({ severity: "warning", code, message, ...extra });
  };

  // --- Format and grid -------------------------------------------------------------------
  if (m.format !== MAP_FORMAT_VERSION) err(IssueCode.FormatVersion, `format ${m.format} != ${MAP_FORMAT_VERSION}`);
  if (!isValidMapSize(m.width) || !isValidMapSize(m.height)) {
    err(
      IssueCode.SizeInvalid,
      `size ${m.width}x${m.height}: edges must be multiples of ${MAP_CHUNK} in [${MAP_MIN_SIZE}, ${MAP_MAX_SIZE}]`,
    );
  }
  const n = m.width * m.height;
  if (m.heights.length !== n || m.terrain.length !== n || m.flags.length !== n) {
    err(IssueCode.GridLength, `grids must have width*height = ${n} cells`);
    return issues; // nothing below is safe to run
  }
  const maxTerrain = TerrainType.Crystal;
  const knownFlags = CellFlag.Bedrock | CellFlag.Ramp | CellFlag.Footprint;
  let badH = -1;
  let badT = -1;
  let badF = -1;
  let footprint = -1;
  for (let i = 0; i < n; i++) {
    if (badH < 0 && m.heights[i] > MAP_MAX_HEIGHT) badH = i;
    if (badT < 0 && m.terrain[i] > maxTerrain) badT = i;
    if (badF < 0 && (m.flags[i] & ~knownFlags) !== 0) badF = i;
    if (footprint < 0 && (m.flags[i] & CellFlag.Footprint) !== 0) footprint = i;
  }
  const at = (i: number): CellPos => ({ x: i % m.width, y: (i / m.width) | 0 });
  if (badH >= 0) err(IssueCode.HeightRange, `height ${m.heights[badH]} > ${MAP_MAX_HEIGHT}`, { at: at(badH) });
  if (badT >= 0) err(IssueCode.TerrainInvalid, `unknown terrain type ${m.terrain[badT]}`, { at: at(badT) });
  if (badF >= 0) err(IssueCode.FlagInvalid, `unknown flag bits ${m.flags[badF]}`, { at: at(badF) });
  if (footprint >= 0) {
    warn(IssueCode.FootprintSaved, "Footprint flag is derived at load and is not saved", { at: at(footprint) });
  }

  // --- Meta ------------------------------------------------------------------------------
  const meta = m.meta;
  if (typeof meta.id !== "string" || !KEBAB.test(meta.id)) err(IssueCode.MetaId, `id "${meta.id}" must be kebab-case`);
  if (typeof meta.name !== "string" || meta.name.trim() === "") err(IssueCode.MetaName, "name is empty");
  if (!BIOMES.includes(meta.biome)) err(IssueCode.MetaBiome, `unknown biome "${meta.biome}"`);
  if (meta.players !== 2 && meta.players !== 4 && meta.players !== 6) {
    err(IssueCode.MetaPlayers, `players must be 2, 4 or 6 (got ${meta.players})`);
  }
  if (!isInt(meta.teams) || meta.teams < 2 || meta.teams > meta.players) {
    err(IssueCode.MetaTeams, `teams must be in [2, players] (got ${meta.teams})`);
  }
  if (!SYMMETRIES.includes(meta.symmetry)) err(IssueCode.MetaSymmetry, `unknown symmetry "${meta.symmetry}"`);
  for (const d of meta.disasterPool) {
    if (!DISASTERS.includes(d)) err(IssueCode.DisasterUnknown, `unknown disaster "${d}" in pool`);
  }
  if (meta.disasterPool.length === 0) warn(IssueCode.DisasterPoolEmpty, "disaster pool is empty (no events)");

  // --- Objects: shape --------------------------------------------------------------------
  const ids = new Set<string>();
  const valid: MapObject[] = [];
  for (const o of m.objects) {
    const objectId = typeof o.id === "string" ? o.id : undefined;
    if (!objectId) {
      err(IssueCode.ObjectIdEmpty, "object without id");
      continue;
    }
    if (ids.has(objectId)) err(IssueCode.ObjectIdDuplicate, `duplicate object id "${objectId}"`, { objectId });
    ids.add(objectId);
    if (!OBJECT_KINDS.includes(o.kind)) {
      err(IssueCode.ObjectKind, `unknown object kind "${o.kind}"`, { objectId });
      continue;
    }
    if (!o.pos || !isInt(o.pos.x) || !isInt(o.pos.y) || !inBounds(m, o.pos.x, o.pos.y)) {
      err(IssueCode.ObjectOutOfBounds, `object "${objectId}" is outside the map`, { objectId });
      continue;
    }
    const field = fieldProblem(o);
    if (field) {
      err(IssueCode.ObjectField, `object "${objectId}": ${field}`, { objectId, at: o.pos });
      continue;
    }
    valid.push(o);
  }

  // --- Objects: placement ----------------------------------------------------------------
  for (const o of valid) {
    const t = m.terrain[idx(m, o.pos.x, o.pos.y)];
    const isBridge = o.kind === "prop" && o.prop === "bridge";
    if (t === TerrainType.Water && !isBridge && o.kind !== "disasterZone") {
      err(IssueCode.ObjectOnWater, `${o.kind} "${o.id}" is on water`, { objectId: o.id, at: o.pos });
    }
    const groundObject =
      o.kind === "startHub" || o.kind === "expansionPad" || o.kind === "resourceNode" || o.kind === "controlPoint";
    if (groundObject && t === TerrainType.Crystal) {
      err(IssueCode.ObjectOnBlocked, `${o.kind} "${o.id}" is on crystal`, { objectId: o.id, at: o.pos });
    }
  }

  // --- Hubs ------------------------------------------------------------------------------
  const hubs = valid.filter((o): o is Extract<MapObject, { kind: "startHub" }> => o.kind === "startHub");
  const bySlot = new Map<number, (typeof hubs)[number]>();
  for (const h of hubs) {
    if (!isInt(h.slot) || h.slot < 0 || h.slot >= meta.players) {
      err(IssueCode.HubSlotInvalid, `hub "${h.id}" slot ${h.slot} not in [0, ${meta.players})`, { objectId: h.id });
      continue;
    }
    if (!isInt(h.team) || h.team < 0 || h.team >= meta.teams) {
      err(IssueCode.HubTeamInvalid, `hub "${h.id}" team ${h.team} not in [0, ${meta.teams})`, { objectId: h.id });
    }
    if (bySlot.has(h.slot)) err(IssueCode.HubDuplicateSlot, `slot ${h.slot} has more than one hub`, { objectId: h.id });
    else bySlot.set(h.slot, h);
  }
  for (let s = 0; s < meta.players; s++) {
    if (!bySlot.has(s)) err(IssueCode.HubMissing, `no startHub for slot ${s}`);
  }
  const slotHubs = [...bySlot.values()].sort((a, b) => a.slot - b.slot);
  if (isInt(meta.teams) && meta.teams >= 2) {
    const perTeam = new Array<number>(meta.teams).fill(0);
    for (const h of slotHubs) if (h.team >= 0 && h.team < meta.teams) perTeam[h.team]++;
    if (perTeam.some((c) => c !== perTeam[0])) {
      err(IssueCode.TeamsUnbalanced, `teams have unequal hub counts (${perTeam.join("/")})`);
    }
  }
  for (const h of slotHubs) {
    const c = idx(m, h.pos.x, h.pos.y);
    const h0 = m.heights[c];
    const pad = discCells(m, h.pos.x, h.pos.y, HUB_PAD_RADIUS);
    if (
      pad.some((p) => m.heights[p] !== h0 || m.terrain[p] === TerrainType.Water || m.terrain[p] === TerrainType.Crystal)
    ) {
      warn(IssueCode.HubPadUneven, `hub "${h.id}" pad (r=${HUB_PAD_RADIUS}) is not flat dry ground`, {
        objectId: h.id,
        at: h.pos,
      });
    }
  }

  // --- Connectivity (same passability rule as the sim) -------------------------------------
  const hubDist = new Map<string, Int32Array>();
  for (const h of slotHubs) {
    const d = bfsDistances(m, [idx(m, h.pos.x, h.pos.y)]);
    hubDist.set(h.id, d);
    const enemies = slotHubs.filter((e) => e.team !== h.team);
    if (enemies.length > 0 && !enemies.some((e) => d[idx(m, e.pos.x, e.pos.y)] >= 0)) {
      err(IssueCode.HubUnreachable, `hub "${h.id}" (slot ${h.slot}) has no ground path to an enemy hub`, {
        objectId: h.id,
        at: h.pos,
      });
    }
  }
  for (const o of valid) {
    if (o.kind !== "expansionPad" && o.kind !== "controlPoint" && o.kind !== "resourceNode") continue;
    const c = idx(m, o.pos.x, o.pos.y);
    let reached = false;
    for (const d of hubDist.values()) if (d[c] >= 0) reached = true;
    if (!reached && hubDist.size > 0) {
      warn(IssueCode.ObjectUnreachable, `${o.kind} "${o.id}" cannot be reached from any hub`, {
        objectId: o.id,
        at: o.pos,
      });
    }
  }

  // Bedrock lanes: a path over Bedrock-flagged cells from near each hub to near an enemy hub.
  const isLane = (c: number): boolean => (m.flags[c] & CellFlag.Bedrock) !== 0;
  for (const h of slotHubs) {
    const starts = discCells(m, h.pos.x, h.pos.y, LANE_SEARCH_RADIUS).filter(isLane);
    const d = bfsDistances(m, starts, isLane);
    const enemies = slotHubs.filter((e) => e.team !== h.team);
    if (enemies.length === 0) continue;
    const ok = enemies.some((e) => discCells(m, e.pos.x, e.pos.y, LANE_SEARCH_RADIUS).some((c) => d[c] >= 0));
    if (!ok) {
      err(IssueCode.BedrockLaneMissing, `no bedrock lane from hub "${h.id}" to an enemy hub`, {
        objectId: h.id,
        at: h.pos,
      });
    }
  }

  // --- Win condition and disasters ---------------------------------------------------------
  const cps = valid.filter((o) => o.kind === "controlPoint").length;
  if (cps !== EXPECTED_CONTROL_POINTS) {
    warn(IssueCode.ControlPointCount, `${cps} control points; the default mode expects ${EXPECTED_CONTROL_POINTS}`);
  }
  for (const o of valid) {
    if (o.kind !== "disasterZone") continue;
    for (const h of slotHubs) {
      const reach = o.radius + DISASTER_HUB_CLEARANCE;
      if (dist2(o.pos, h.pos) < reach * reach) {
        err(
          IssueCode.DisasterZoneNearHub,
          `disaster zone "${o.id}" comes within ${DISASTER_HUB_CLEARANCE} cells (20 m) of hub "${h.id}"`,
          { objectId: o.id, at: o.pos },
        );
        break;
      }
    }
    for (const d of o.disasters) {
      if (!meta.disasterPool.includes(d)) {
        warn(IssueCode.DisasterNotInPool, `zone "${o.id}" lists "${d}" which is not in the map's pool`, {
          objectId: o.id,
        });
      }
    }
  }

  // --- Symmetry ----------------------------------------------------------------------------
  const sym = meta.symmetry;
  if (SYMMETRIES.includes(sym) && sym !== "none") {
    const k = symmetryOrder(sym);
    if (symmetryRequiresSquare(sym) && m.width !== m.height) {
      err(IssueCode.SymmetryNeedsSquare, `symmetry ${sym} requires a square map`);
    } else {
      if (meta.players % k !== 0 && !(sym === "rot-90" && meta.players === 2)) {
        warn(IssueCode.SymmetryPlayers, `${meta.players} players do not divide evenly under ${sym}`);
      }
      const cells = symmetryCellMismatches(m);
      if (cells.count > 0) {
        err(
          IssueCode.SymmetryCells,
          `${cells.count} cells differ from their ${sym} image`,
          cells.first ? { at: cells.first } : {},
        );
      }
      for (const o of valid) {
        for (let j = 1; j < k; j++) {
          const p = transformPos(m, sym, o.pos, j);
          if (o.kind === "startHub" && (j * meta.players) % k !== 0) continue;
          const match = valid.some(
            (q) => Math.abs(q.pos.x - p.x) <= 1 && Math.abs(q.pos.y - p.y) <= 1 && sameShape(o, q),
          );
          if (!match) {
            err(IssueCode.SymmetryObjects, `${o.kind} "${o.id}" has no ${sym} counterpart near (${p.x}, ${p.y})`, {
              objectId: o.id,
              at: o.pos,
            });
            break;
          }
        }
      }
    }
  }

  // --- Fairness ------------------------------------------------------------------------------
  const hubErrors = issues.some((i) => i.severity === "error" && i.code.startsWith("HUB_"));
  if (!opts.skipFairness && !hubErrors && slotHubs.length === meta.players) {
    const f = fairness(m);
    if (f.score < RANKED_FAIRNESS) {
      const msg = `fairness ${f.score.toFixed(3)} < ${RANKED_FAIRNESS}`;
      if (meta.tags.includes("ranked")) err(IssueCode.FairnessLow, `${msg} (required for ranked)`);
      else warn(IssueCode.FairnessLow, msg);
    }
  }
  return issues;
}

function fieldProblem(o: MapObject): string | null {
  switch (o.kind) {
    case "startHub":
      return isInt(o.slot) && isInt(o.team) ? null : "slot and team must be integers";
    case "expansionPad":
      return null;
    case "resourceNode":
      return isInt(o.supply) && o.supply > 0 ? null : "supply must be a positive integer";
    case "controlPoint":
      return isInt(o.radius) && o.radius > 0 ? null : "radius must be a positive integer";
    case "prop":
      if (!PROP_KINDS.includes(o.prop)) return `unknown prop "${o.prop}"`;
      if (!isInt(o.hp) || o.hp < 0) return "hp must be a non-negative integer";
      if (o.dropsSupply !== undefined && (!isInt(o.dropsSupply) || o.dropsSupply < 0)) return "bad dropsSupply";
      if (o.rotation !== undefined && ![0, 1, 2, 3].includes(o.rotation)) return "rotation must be 0..3";
      return null;
    case "disasterZone":
      if (!isInt(o.radius) || o.radius <= 0) return "radius must be a positive integer";
      if (!Array.isArray(o.disasters) || o.disasters.length === 0) return "disasters must be a non-empty list";
      return o.disasters.every((d) => DISASTERS.includes(d)) ? null : "unknown disaster id";
  }
}

/** Same kind and same gameplay parameters (position, id, slot/team and rotation excluded). */
function sameShape(a: MapObject, b: MapObject): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "resourceNode":
      return b.kind === a.kind && b.supply === a.supply;
    case "controlPoint":
      return b.kind === a.kind && b.radius === a.radius;
    case "prop":
      return b.kind === a.kind && b.prop === a.prop && b.hp === a.hp && (b.dropsSupply ?? 0) === (a.dropsSupply ?? 0);
    case "disasterZone":
      return (
        b.kind === a.kind && b.radius === a.radius && [...b.disasters].sort().join() === [...a.disasters].sort().join()
      );
    default:
      return true;
  }
}

/** Convenience: true if no issue has severity "error". */
export function isMapValid(issues: readonly MapIssue[]): boolean {
  return !issues.some((i) => i.severity === "error");
}
