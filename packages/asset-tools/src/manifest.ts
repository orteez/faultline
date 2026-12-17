/**
 * Content-hashed asset manifest (ADR-0016 sec. 2/3). Deterministic: same inputs -> byte-identical
 * manifest, so it can be committed and diffed. Runtime URLs are immutable (`name.<hash>.ext`).
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Budgets, listAssetFiles, packOf, wireSize } from "./budgets.ts";

export const HASH_LENGTH = 16;

export function contentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, HASH_LENGTH);
}

/** `units/tank_lod0.glb` + hash -> `units/tank_lod0.<hash>.glb` */
export function hashedName(path: string, hash: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot <= slash) return `${path}.${hash}`;
  return `${path.slice(0, dot)}.${hash}${path.slice(dot)}`;
}

export interface ManifestEntry {
  hash: string;
  /** Hashed path relative to the asset base URL. Cache-Control: immutable. */
  file: string;
  pack: string;
  bytes: number;
  wireBytes: number;
}

export interface ManifestPack {
  /** Load order (ADR-0016 stages): lower loads first. */
  order: number;
  hash: string;
  bytes: number;
  wireBytes: number;
  files: string[];
}

export interface AssetManifest {
  version: 1;
  generator: string;
  /** Hash over every entry hash; changes iff any asset changes. Goes into the build manifest (ADR-0013). */
  buildHash: string;
  packs: Record<string, ManifestPack>;
  assets: Record<string, ManifestEntry>;
}

export interface FileInput {
  path: string;
  bytes: Uint8Array;
}

/** Pure manifest builder (tested); `buildManifest` reads the files from disk. */
export function manifestFromFiles(files: readonly FileInput[], budgets: Budgets): AssetManifest {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const assets: Record<string, ManifestEntry> = {};
  const packs: Record<string, ManifestPack> = {};
  budgets.packs.forEach((p, order) => {
    packs[p.id] = { order, hash: "", bytes: 0, wireBytes: 0, files: [] };
  });
  for (const f of sorted) {
    const hash = contentHash(f.bytes);
    const pack = packOf(f.path, budgets);
    const entry: ManifestEntry = {
      hash,
      file: hashedName(f.path, hash),
      pack,
      bytes: f.bytes.length,
      wireBytes: wireSize(f.path, f.bytes),
    };
    assets[f.path] = entry;
    const p = packs[pack] as ManifestPack;
    p.files.push(f.path);
    p.bytes += entry.bytes;
    p.wireBytes += entry.wireBytes;
  }
  for (const p of Object.values(packs)) {
    p.hash = contentHash(new TextEncoder().encode(p.files.map((f) => `${f}:${assets[f]?.hash}`).join("\n")));
  }
  const buildHash = contentHash(
    new TextEncoder().encode(
      Object.entries(assets)
        .map(([k, v]) => `${k}:${v.hash}`)
        .join("\n"),
    ),
  );
  return { version: 1, generator: "@faultline/asset-tools", buildHash, packs, assets };
}

export function buildManifest(root: string, budgets: Budgets): AssetManifest {
  const files = listAssetFiles(root, budgets.exclude).map((path) => ({
    path,
    bytes: new Uint8Array(readFileSync(join(root, path))),
  }));
  return manifestFromFiles(files, budgets);
}

/** Copy every asset to `outDir/<hashed path>` for upload to the CDN / client public dir. */
export function emitHashed(root: string, manifest: AssetManifest, outDir: string): number {
  let n = 0;
  for (const [src, e] of Object.entries(manifest.assets)) {
    const dst = join(outDir, e.file);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(root, src), dst);
    n++;
  }
  return n;
}

/**
 * JSON.stringify(…, 2) with short primitive arrays collapsed onto one line when they fit in 120
 * columns — the same layout Biome's formatter produces, so `biome check` leaves generated files alone.
 */
export function stableJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  const collapsed = text.replace(
    /^( *)("[^"\n]*": )?\[\n((?: *(?:"[^"\n]*"|-?[\d.eE+-]+|true|false|null),?\n)+) *\]/gm,
    (all, indent: string, key: string | undefined, body: string) => {
      const items = body
        .split("\n")
        .map((l) => l.trim().replace(/,$/, ""))
        .filter((l) => l.length > 0);
      const line = `${indent}${key ?? ""}[${items.join(", ")}]`;
      return line.length <= 120 ? line : all;
    },
  );
  return `${collapsed}\n`;
}

export function serializeManifest(m: AssetManifest): string {
  return stableJson(m);
}
