/**
 * Asset budgets (ADR-0015 / ADR-0016) and the CI checker behind `fl-assets budget`.
 * Config lives in assets/budgets.json; see assets/README.md for the rules in prose.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { brotliCompressSync, constants as zc } from "node:zlib";
import { matchesAny } from "./glob.ts";
import { inspectGlb } from "./gltf-stats.ts";
import { readImageInfo } from "./image-info.ts";

export interface TriangleLimit {
  /** Hard limit: exceeding it is an error. */
  max: number;
  /** Soft floor: below it is a warning (under-detailed for the style target). */
  min?: number;
}

export interface CategoryBudget {
  id: string;
  /** RegExp source matched against the POSIX path relative to the assets root. First match wins. */
  pattern: string;
  /** Number of LOD files expected per model (`_lod0` .. `_lod{n-1}`). */
  lods?: number;
  /** Triangle limits per LOD index. */
  triangles?: TriangleLimit[];
  maxFileKB?: number;
  maxMaterials?: number;
  /** Minimum team-mask surface coverage (0..1). */
  teamMaskMin?: number;
  /** Max texture dimension (images or textures embedded in glTF). */
  maxTextureDim?: number;
}

export interface PackBudget {
  id: string;
  /** Wire (compressed-transfer) size budget in MB (1 MB = 1,000,000 bytes). null = no per-pack limit. */
  maxMB: number | null;
  /** Globs relative to the assets root. A file belongs to the first pack whose globs match. */
  include: string[];
}

export interface Budgets {
  version: 1;
  /** Globs (relative to assets root) ignored by budget + manifest. */
  exclude: string[];
  categories: CategoryBudget[];
  packs: PackBudget[];
  totals: {
    /** Packs downloaded before the first match (ADR-0016 stages 0-3). */
    firstMatchPacks: string[];
    /** Non-asset bytes in those stages (shell JS, three, sim worker, content DB) reserved from the total. */
    engineReserveMB: number;
    firstMatchMB: number;
    totalMB: number;
  };
}

export type Severity = "error" | "warn";

export interface Finding {
  severity: Severity;
  file: string;
  message: string;
}

export interface AssetRow {
  file: string;
  category: string;
  pack: string;
  lod: number | null;
  bytes: number;
  wireBytes: number;
  triangles: number | null;
  triangleLimit: number | null;
  teamMask: number | null;
  maxDim: number | null;
  status: "ok" | "warn" | "error";
}

export interface BudgetReport {
  rows: AssetRow[];
  packs: { id: string; files: number; wireBytes: number; maxBytes: number | null; status: "ok" | "error" }[];
  firstMatchBytes: number;
  totalBytes: number;
  findings: Finding[];
  ok: boolean;
}

const MB = 1_000_000;
const COMPRESSIBLE = /\.(glb|gltf|bin|json|css|js|svg|txt)$/i;

export function loadBudgets(path: string): Budgets {
  const b = JSON.parse(readFileSync(path, "utf8")) as Budgets;
  if (b.version !== 1) throw new Error(`${path}: unsupported budgets version ${String(b.version)}`);
  return b;
}

/** Recursively list files under root as sorted POSIX relative paths, minus excludes. */
export function listAssetFiles(root: string, exclude: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else {
        const rel = relative(root, full).split(sep).join("/");
        if (!matchesAny(rel, exclude)) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/** Bytes on the wire: brotli for compressible types (CDN precompresses), raw otherwise. */
export function wireSize(file: string, bytes: Uint8Array): number {
  if (!COMPRESSIBLE.test(file)) return bytes.length;
  return Math.min(bytes.length, brotliCompressSync(bytes, { params: { [zc.BROTLI_PARAM_QUALITY]: 9 } }).length);
}

export function packOf(file: string, budgets: Budgets): string {
  for (const p of budgets.packs) if (matchesAny(file, p.include)) return p.id;
  return budgets.packs[budgets.packs.length - 1]?.id ?? "background";
}

export function categoryOf(file: string, budgets: Budgets): { cat: CategoryBudget | null; lod: number | null } {
  const base = file.slice(file.lastIndexOf("/") + 1);
  for (const c of budgets.categories) {
    if (new RegExp(c.pattern).test(file)) {
      const m = /_lod(\d+)\./.exec(base);
      return { cat: c, lod: m ? Number(m[1]) : null };
    }
  }
  return { cat: null, lod: null };
}

/** Pure part of the check: evaluate one asset's measured stats against its category. */
export function evaluateAsset(
  file: string,
  cat: CategoryBudget | null,
  lod: number | null,
  m: {
    bytes: number;
    triangles: number | null;
    materials: number | null;
    teamMask: number | null;
    maxDim: number | null;
  },
): Finding[] {
  const f: Finding[] = [];
  if (!cat) return f;
  const err = (message: string) => f.push({ severity: "error", file, message });
  const warn = (message: string) => f.push({ severity: "warn", file, message });
  if (cat.maxFileKB !== undefined && m.bytes > cat.maxFileKB * 1000) {
    err(`file ${(m.bytes / 1000).toFixed(1)} KB > ${cat.maxFileKB} KB`);
  }
  if (cat.triangles && m.triangles !== null) {
    const limit = cat.triangles[lod ?? 0];
    if (!limit) err(`LOD${lod} not allowed (category ${cat.id} has ${cat.triangles.length} LODs)`);
    else {
      if (m.triangles > limit.max) err(`LOD${lod ?? 0} ${m.triangles} tris > ${limit.max}`);
      if (limit.min !== undefined && m.triangles < limit.min) {
        warn(`LOD${lod ?? 0} ${m.triangles} tris < ${limit.min} (under-detailed vs style target)`);
      }
    }
  }
  if (cat.maxMaterials !== undefined && m.materials !== null && m.materials > cat.maxMaterials) {
    err(`${m.materials} materials > ${cat.maxMaterials} (one shared faction material per unit)`);
  }
  if (cat.teamMaskMin !== undefined) {
    if (m.teamMask === null) err("no team mask (COLOR_0 alpha) found");
    else if (m.teamMask < cat.teamMaskMin) {
      err(`team mask covers ${(m.teamMask * 100).toFixed(1)}% < ${(cat.teamMaskMin * 100).toFixed(0)}%`);
    }
  }
  if (cat.maxTextureDim !== undefined && m.maxDim !== null && m.maxDim > cat.maxTextureDim) {
    err(`texture ${m.maxDim}px > ${cat.maxTextureDim}px`);
  }
  return f;
}

/** LOD chain checks: every model has lod0..lodN-1, and triangle counts decrease. */
export function checkLodChains(rows: readonly AssetRow[], budgets: Budgets): Finding[] {
  const f: Finding[] = [];
  const groups = new Map<string, AssetRow[]>();
  for (const r of rows) {
    if (r.lod === null) continue;
    const key = r.file.replace(/_lod\d+\./, "_lod*.");
    const g = groups.get(key) ?? [];
    g.push(r);
    groups.set(key, g);
  }
  for (const [key, g] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cat = budgets.categories.find((c) => c.id === g[0]?.category);
    const want = cat?.lods ?? 1;
    const have = new Set(g.map((r) => r.lod));
    for (let i = 0; i < want; i++) {
      if (!have.has(i)) f.push({ severity: "error", file: key, message: `missing LOD${i} (expected ${want} LODs)` });
    }
    const sorted = [...g].sort((a, b) => (a.lod as number) - (b.lod as number));
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1] as AssetRow;
      const b = sorted[i] as AssetRow;
      if (a.triangles !== null && b.triangles !== null && b.triangles >= a.triangles) {
        f.push({
          severity: "warn",
          file: key,
          message: `LOD${b.lod} (${b.triangles}) not lighter than LOD${a.lod} (${a.triangles})`,
        });
      }
    }
  }
  return f;
}

export function checkPacks(
  rows: readonly AssetRow[],
  budgets: Budgets,
): { packs: BudgetReport["packs"]; firstMatchBytes: number; totalBytes: number; findings: Finding[] } {
  const findings: Finding[] = [];
  const packs = budgets.packs.map((p) => {
    const files = rows.filter((r) => r.pack === p.id);
    const wireBytes = files.reduce((n, r) => n + r.wireBytes, 0);
    const maxBytes = p.maxMB === null ? null : p.maxMB * MB;
    const over = maxBytes !== null && wireBytes > maxBytes;
    if (over) {
      findings.push({
        severity: "error",
        file: `pack:${p.id}`,
        message: `${(wireBytes / MB).toFixed(2)} MB > ${p.maxMB} MB`,
      });
    }
    return { id: p.id, files: files.length, wireBytes, maxBytes, status: over ? ("error" as const) : ("ok" as const) };
  });
  const t = budgets.totals;
  const firstAssets = packs.filter((p) => t.firstMatchPacks.includes(p.id)).reduce((n, p) => n + p.wireBytes, 0);
  const firstMatchBytes = firstAssets + t.engineReserveMB * MB;
  const totalBytes = rows.reduce((n, r) => n + r.wireBytes, 0) + t.engineReserveMB * MB;
  if (firstMatchBytes > t.firstMatchMB * MB) {
    findings.push({
      severity: "error",
      file: "total:first-match",
      message: `${(firstMatchBytes / MB).toFixed(2)} MB (incl. ${t.engineReserveMB} MB engine) > ${t.firstMatchMB} MB`,
    });
  }
  if (totalBytes > t.totalMB * MB) {
    findings.push({
      severity: "error",
      file: "total:all",
      message: `${(totalBytes / MB).toFixed(2)} MB > ${t.totalMB} MB`,
    });
  }
  return { packs, firstMatchBytes, totalBytes, findings };
}

/** Scan an assets root and check everything. */
export async function runBudget(root: string, budgets: Budgets): Promise<BudgetReport> {
  const findings: Finding[] = [];
  const rows: AssetRow[] = [];
  for (const file of listAssetFiles(root, budgets.exclude)) {
    const bytes = new Uint8Array(readFileSync(join(root, file)));
    const { cat, lod } = categoryOf(file, budgets);
    let triangles: number | null = null;
    let materials: number | null = null;
    let teamMask: number | null = null;
    let maxDim: number | null = null;
    if (/\.(glb|gltf)$/i.test(file)) {
      try {
        const s = await inspectGlb(bytes);
        triangles = s.triangles;
        materials = s.materials;
        teamMask = s.teamMaskCoverage;
        const dims = s.textures.map((t) => Math.max(t.width, t.height));
        maxDim = dims.length ? Math.max(...dims) : null;
      } catch (e) {
        findings.push({ severity: "error", file, message: `unreadable glTF: ${(e as Error).message}` });
      }
    } else {
      const info = readImageInfo(bytes);
      if (info) maxDim = Math.max(info.width, info.height);
    }
    const f = evaluateAsset(file, cat, lod, { bytes: bytes.length, triangles, materials, teamMask, maxDim });
    findings.push(...f);
    const limit = cat?.triangles?.[lod ?? 0]?.max ?? null;
    rows.push({
      file,
      category: cat?.id ?? "other",
      pack: packOf(file, budgets),
      lod,
      bytes: bytes.length,
      wireBytes: wireSize(file, bytes),
      triangles,
      triangleLimit: triangles === null ? null : limit,
      teamMask,
      maxDim,
      status: f.some((x) => x.severity === "error") ? "error" : f.length ? "warn" : "ok",
    });
  }
  findings.push(...checkLodChains(rows, budgets));
  const p = checkPacks(rows, budgets);
  findings.push(...p.findings);
  return {
    rows,
    packs: p.packs,
    firstMatchBytes: p.firstMatchBytes,
    totalBytes: p.totalBytes,
    findings,
    ok: !findings.some((x) => x.severity === "error"),
  };
}

function table(head: string[], body: string[][]): string {
  const w = head.map((h, i) => Math.max(h.length, ...body.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) =>
    r.map((c, i) => (i === 0 ? c.padEnd(w[i] as number) : c.padStart(w[i] as number))).join("  ");
  return [line(head), w.map((n) => "-".repeat(n)).join("  "), ...body.map(line)].join("\n");
}

export function formatReport(r: BudgetReport, opts: { verbose?: boolean } = {}): string {
  const kb = (n: number) => (n / 1000).toFixed(1);
  const shown = opts.verbose ? r.rows : r.rows.filter((x) => x.status !== "ok" || x.triangles !== null);
  const body = shown.map((x) => [
    x.file,
    x.category,
    x.pack,
    x.triangles === null ? "-" : `${x.triangles}${x.triangleLimit ? `/${x.triangleLimit}` : ""}`,
    x.teamMask === null ? "-" : `${(x.teamMask * 100).toFixed(0)}%`,
    x.maxDim === null ? "-" : `${x.maxDim}`,
    kb(x.bytes),
    kb(x.wireBytes),
    x.status.toUpperCase(),
  ]);
  const out = [table(["asset", "category", "pack", "tris", "team", "tex", "KB", "wire KB", "status"], body), ""];
  out.push(
    table(
      ["pack", "files", "wire MB", "budget MB", "status"],
      r.packs.map((p) => [
        p.id,
        String(p.files),
        (p.wireBytes / MB).toFixed(2),
        p.maxBytes === null ? "-" : (p.maxBytes / MB).toFixed(2),
        p.status.toUpperCase(),
      ]),
    ),
  );
  out.push("");
  out.push(`first match (stages 0-3 incl. engine reserve): ${(r.firstMatchBytes / MB).toFixed(2)} MB`);
  out.push(`total install: ${(r.totalBytes / MB).toFixed(2)} MB`);
  const errors = r.findings.filter((f) => f.severity === "error");
  const warns = r.findings.filter((f) => f.severity === "warn");
  if (warns.length) out.push("", `warnings (${warns.length}):`, ...warns.map((f) => `  WARN  ${f.file}: ${f.message}`));
  if (errors.length)
    out.push("", `errors (${errors.length}):`, ...errors.map((f) => `  ERROR ${f.file}: ${f.message}`));
  out.push("", r.ok ? "budget: OK" : "budget: FAILED");
  return out.join("\n");
}
