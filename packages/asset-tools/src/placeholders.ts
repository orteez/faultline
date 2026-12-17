/**
 * `fl-assets placeholders`: the procedural placeholder kit (assets/placeholders/).
 *
 * Every GDD unit (both factions), every building, the neutral props, the gradient atlases, the
 * per-biome strata textures and the leader VFX swatch sheet — generated from @faultline/art-tokens
 * so the game is fully playable and budget-checked before any Blender asset exists. Real assets
 * replace these one file at a time under the same names (assets/README.md).
 *
 * LODs: each archetype is rebuilt with a lower detail factor `d` (segment counts) and a higher
 * `lod` index (drops small parts) until it fits the LOD's triangle target.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ART_TOKENS_VERSION, type AtlasKind, BIOME_IDS, FACTION_IDS, type FactionId } from "@faultline/art-tokens";
import { getIO } from "./io.ts";
import { stableJson } from "./manifest.ts";
import { MeshBuilder, meshToDocument } from "./mesh/builder.ts";
import { BUILDINGS, buildingFileBase } from "./mesh/buildings.ts";
import { PROPS } from "./mesh/props.ts";
import { Style } from "./mesh/style.ts";
import { UNITS, unitFileBase } from "./mesh/units.ts";
import { optimizeDocument } from "./optimize.ts";
import { ATLAS_KINDS, atlasPng, strataPng, teamPalettePng, vfxSwatchPng } from "./textures.ts";

/** Triangle window per LOD: generator aims for `target`, must stay within [min, max]. */
export interface LodTarget {
  target: number;
  max: number;
  min?: number;
}

/** Mirrors assets/budgets.json (units: ADR-0016 LOD0 1.5–3k, LOD1 ≤ 1.2k, LOD2 ≤ 400). */
export const UNIT_LODS: readonly LodTarget[] = [
  { target: 2600, max: 3000, min: 1500 },
  { target: 1000, max: 1200 },
  { target: 340, max: 400 },
];
export const BUILDING_LODS: readonly LodTarget[] = [
  { target: 3600, max: 6000 },
  { target: 1100, max: 1500 },
  { target: 450, max: 600 },
];
export const PROP_LODS: readonly LodTarget[] = [
  { target: 900, max: 1500 },
  { target: 300, max: 400 },
];

/** Minimum team-mask surface share for units and buildings (GDD: >= 30%). */
export const TEAM_MASK_MIN = 0.3;

type Build = (s: Style) => void;

function buildAt(build: Build, atlas: AtlasKind, d: number, lod: number): MeshBuilder {
  const b = new MeshBuilder(atlas);
  build(new Style(b, atlas, d, lod));
  return b;
}

/** Largest detail factor whose triangle count fits under the LOD target. */
export function fitLod(build: Build, atlas: AtlasKind, lod: number, t: LodTarget): { d: number; builder: MeshBuilder } {
  let best: { d: number; builder: MeshBuilder } | null = null;
  // Detail factors from very fine to very coarse; segment counts are clamped to minimums inside Style.
  for (let d = 4; d >= 0.05; d *= 0.92) {
    const b = buildAt(build, atlas, d, lod);
    if (b.triangles <= t.target) {
      best = { d, builder: b };
      break;
    }
  }
  if (!best) {
    const d = 0.05;
    best = { d, builder: buildAt(build, atlas, d, lod) };
  }
  return best;
}

export interface PlaceholderModel {
  /** Path relative to the placeholders dir, without `_lodN.glb`. */
  base: string;
  kind: "unit" | "building" | "prop";
  contentId: string;
  faction: FactionId | "neutral";
  lods: { file: string; triangles: number; teamCoverage: number; bytes: number }[];
}

export interface PlaceholderReport {
  models: PlaceholderModel[];
  textures: { file: string; bytes: number }[];
  problems: string[];
}

export interface PlaceholderOptions {
  /** Output dir (default assets/placeholders). Wiped before writing. */
  out: string;
  /** Skip meshopt compression (debug: open the .glb in any viewer). */
  noMeshopt?: boolean;
  log?: (m: string) => void;
}

async function writeModel(
  outDir: string,
  rel: string,
  builder: MeshBuilder,
  meta: { name: string; atlas: AtlasKind; extras: Record<string, unknown> },
  noMeshopt: boolean,
): Promise<{ bytes: number; triangles: number; teamCoverage: number }> {
  const mesh = builder.build();
  const doc = meshToDocument(mesh, {
    name: meta.name,
    atlas: meta.atlas,
    extras: { ...meta.extras, triangles: mesh.triangles, teamCoverage: Number(mesh.teamCoverage.toFixed(3)) },
  });
  await optimizeDocument(doc, { noMeshopt, textures: "none" });
  const io = await getIO();
  const bytes = await io.writeBinary(doc);
  const path = join(outDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { bytes: bytes.length, triangles: mesh.triangles, teamCoverage: mesh.teamCoverage };
}

export async function generatePlaceholders(opts: PlaceholderOptions): Promise<PlaceholderReport> {
  const log = opts.log ?? (() => {});
  const out = opts.out;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const report: PlaceholderReport = { models: [], textures: [], problems: [] };
  const noMeshopt = !!opts.noMeshopt;

  const emitModel = async (
    kind: PlaceholderModel["kind"],
    dir: string,
    base: string,
    contentId: string,
    atlas: AtlasKind,
    build: Build,
    targets: readonly LodTarget[],
    extras: Record<string, unknown>,
  ) => {
    const model: PlaceholderModel = {
      base: `${dir}/${base}`,
      kind,
      contentId,
      faction: atlas === "neutral" ? "neutral" : atlas,
      lods: [],
    };
    for (let lod = 0; lod < targets.length; lod++) {
      const t = targets[lod] as LodTarget;
      const { builder } = fitLod(build, atlas, lod, t);
      const file = `${dir}/${base}_lod${lod}.glb`;
      const r = await writeModel(
        out,
        file,
        builder,
        { name: `${base}_lod${lod}`, atlas, extras: { ...extras, lod } },
        noMeshopt,
      );
      model.lods.push({
        file,
        triangles: r.triangles,
        teamCoverage: Number(r.teamCoverage.toFixed(3)),
        bytes: r.bytes,
      });
      if (r.triangles > t.max) report.problems.push(`${file}: ${r.triangles} tris > ${t.max}`);
      if (t.min !== undefined && r.triangles < t.min) report.problems.push(`${file}: ${r.triangles} tris < ${t.min}`);
      if (kind !== "prop" && r.teamCoverage < TEAM_MASK_MIN) {
        report.problems.push(`${file}: team mask ${(r.teamCoverage * 100).toFixed(1)}% < ${TEAM_MASK_MIN * 100}%`);
      }
    }
    log(
      `${model.base.padEnd(52)} ${model.lods.map((l) => String(l.triangles).padStart(5)).join(" ")}  team ${(
        (model.lods[0]?.teamCoverage ?? 0) * 100
      ).toFixed(0)}%`,
    );
    report.models.push(model);
  };

  for (const u of UNITS) {
    await emitModel("unit", "units", unitFileBase(u), u.contentId, u.faction, u.build, UNIT_LODS, {
      contentId: u.contentId,
      name: u.name,
      faction: u.faction,
      role: u.role,
      tier: u.tier,
    });
  }
  for (const faction of FACTION_IDS) {
    for (const b of BUILDINGS) {
      await emitModel(
        "building",
        "buildings",
        buildingFileBase(faction, b),
        b.contentId,
        faction,
        b.build,
        BUILDING_LODS,
        {
          contentId: b.contentId,
          faction,
        },
      );
    }
  }
  for (const p of PROPS) {
    await emitModel("prop", "props", `neutral_${p.id}_t0`, p.id.replace(/-/g, "_"), "neutral", p.build, PROP_LODS, {
      contentId: p.id.replace(/-/g, "_"),
    });
  }

  const tex = (file: string, bytes: Uint8Array) => {
    const path = join(out, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    report.textures.push({ file, bytes: bytes.length });
  };
  for (const k of ATLAS_KINDS) tex(`atlas/${k}_atlas.png`, atlasPng(k));
  for (const b of BIOME_IDS) tex(`terrain/${b}_strata.png`, strataPng(b));
  tex("vfx/leader_swatches.png", vfxSwatchPng());
  tex("ui/team_palettes.png", teamPalettePng());

  const catalog = {
    $comment:
      "GENERATED by `fl-assets placeholders`. Maps content ids to placeholder files (paths relative to this file).",
    artTokensVersion: ART_TOKENS_VERSION,
    models: report.models.map((m) => ({
      contentId: m.contentId,
      kind: m.kind,
      faction: m.faction,
      lods: m.lods.map((l) => ({ file: l.file, triangles: l.triangles, teamCoverage: l.teamCoverage })),
    })),
    textures: report.textures.map((t) => t.file),
  };
  writeFileSync(join(out, "catalog.json"), stableJson(catalog));
  return report;
}
