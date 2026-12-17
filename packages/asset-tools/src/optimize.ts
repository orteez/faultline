/**
 * Runtime optimization pipeline (ADR-0016): dedup, prune, weld, quantize + meshopt compression.
 * Textures: KTX2 (UASTC) via `toktx` (KTX-Software) when it is on PATH; otherwise textures are
 * left untouched and a warning is printed (CI images ship toktx; laptops may not).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Document } from "@gltf-transform/core";
import { KHRTextureBasisu } from "@gltf-transform/extensions";
import { dedup, meshopt, prune, quantize, weld } from "@gltf-transform/functions";
import { getIO, MeshoptEncoder } from "./io.ts";

/** "auto" = KTX2 if toktx exists, else skip with a warning. */
export type TextureMode = "auto" | "ktx2" | "none";

export interface OptimizeOptions {
  textures?: TextureMode;
  /** Skip meshopt compression (plain quantized glTF readable by every viewer, e.g. Blender). */
  noMeshopt?: boolean;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export function hasToktx(): boolean {
  try {
    execFileSync("toktx", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function ktx2Textures(doc: Document, log: (m: string) => void): Promise<void> {
  const textures = doc.getRoot().listTextures();
  if (!textures.length) return;
  const dir = mkdtempSync(join(tmpdir(), "fl-ktx-"));
  try {
    textures.forEach((tex, i) => {
      const img = tex.getImage();
      if (!img || tex.getMimeType() === "image/ktx2") return;
      const ext = tex.getMimeType() === "image/jpeg" ? "jpg" : "png";
      const src = join(dir, `t${i}.${ext}`);
      const dst = join(dir, `t${i}.ktx2`);
      writeFileSync(src, img);
      // UASTC for gradient atlases (ADR-0016); zstd supercompression.
      execFileSync("toktx", [
        "--t2",
        "--encode",
        "uastc",
        "--uastc_quality",
        "2",
        "--zcmp",
        "18",
        "--genmipmap",
        dst,
        src,
      ]);
      tex.setImage(new Uint8Array(readFileSync(dst))).setMimeType("image/ktx2");
      if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.(png|jpe?g|webp)$/i, ".ktx2"));
    });
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    log(`textures: ${textures.length} -> KTX2 (UASTC)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function optimizeDocument(
  doc: Document,
  opts: OptimizeOptions = {},
): Promise<{ textures: "ktx2" | "skipped" | "none" }> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? ((m: string) => console.warn(`fl-assets: ${m}`));
  await doc.transform(dedup(), prune(), weld());

  let textures: "ktx2" | "skipped" | "none" = "none";
  const mode = opts.textures ?? "auto";
  const hasTextures = doc.getRoot().listTextures().length > 0;
  if (hasTextures && mode !== "none") {
    if (hasToktx()) {
      await ktx2Textures(doc, log);
      textures = "ktx2";
    } else if (mode === "ktx2") {
      throw new Error("--textures ktx2 requested but `toktx` (KTX-Software) is not on PATH");
    } else {
      warn("toktx not found: skipping KTX2 texture compression (install KTX-Software for production builds)");
      textures = "skipped";
    }
  }

  if (opts.noMeshopt) {
    await doc.transform(quantize({ quantizePosition: 14, quantizeNormal: 8, quantizeTexcoord: 12, quantizeColor: 8 }));
  } else {
    await MeshoptEncoder.ready;
    // meshopt() = reorder + quantize (same bit depths) + EXT_meshopt_compression.
    await doc.transform(meshopt({ encoder: MeshoptEncoder, level: "medium", quantizePosition: 14, quantizeNormal: 8 }));
  }
  return { textures };
}

export async function optimizeFile(
  input: string,
  output: string,
  opts: OptimizeOptions = {},
): Promise<{ before: number; after: number; textures: string }> {
  const io = await getIO();
  const before = readFileSync(input).length;
  const doc = await io.read(input);
  const r = await optimizeDocument(doc, opts);
  await io.write(output, doc);
  const after = readFileSync(output).length;
  return { before, after, textures: r.textures };
}
