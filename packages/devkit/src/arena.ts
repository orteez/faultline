/**
 * `fl sim ...` — forwards to @faultline/arena (fast headless matches, batches, sweeps, compares).
 * Imported lazily so the rest of `fl` works when the arena package is absent or broken.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./paths.ts";

export interface ArenaModule {
  cli(argv: string[]): Promise<number>;
}

export const ARENA_PACKAGE = "@faultline/arena";

export const ARENA_MISSING = `\`fl sim\` is provided by ${ARENA_PACKAGE} (packages/arena), which is not available in this workspace (absent, or its entry point is missing).
  - If packages/arena exists: add "${ARENA_PACKAGE}": "workspace:*" to packages/devkit/package.json dependencies and run \`pnpm install\`.
  - Otherwise it has not landed yet; see docs/plan/DEV-TOOLS.md.`;

type Importer = (specifier: string) => Promise<unknown>;

/**
 * Resolves the package normally (devkit dependency or hoisted), and falls back to the workspace
 * source (packages/arena, via its package.json "exports") so `fl sim` works before devkit declares
 * the dependency.
 */
const defaultImporter: Importer = async (s) => {
  try {
    return await import(s);
  } catch (err) {
    if (!isModuleNotFound(err, s)) throw err;
    const dir = join(repoRoot(), "packages/arena");
    const pj = join(dir, "package.json");
    if (!existsSync(pj)) throw err;
    const meta = JSON.parse(readFileSync(pj, "utf8")) as { name?: string; exports?: unknown; main?: string };
    if (meta.name !== s) throw err;
    const entry = join(dir, exportEntry(meta.exports) ?? meta.main ?? "./src/index.ts");
    if (!existsSync(entry)) throw err; // package is still being scaffolded
    return import(pathToFileURL(entry).href);
  }
};

function exportEntry(exp: unknown): string | undefined {
  if (typeof exp === "string") return exp;
  if (!exp || typeof exp !== "object") return undefined;
  const dot = (exp as Record<string, unknown>)["."] ?? exp;
  if (typeof dot === "string") return dot;
  if (dot && typeof dot === "object") {
    const d = dot as Record<string, unknown>;
    for (const k of ["import", "default", "node"]) if (typeof d[k] === "string") return d[k] as string;
  }
  return undefined;
}

function isModuleNotFound(err: unknown, specifier: string): boolean {
  const e = err as { code?: string; message?: string };
  return (
    (e?.code === "ERR_MODULE_NOT_FOUND" || e?.code === "MODULE_NOT_FOUND") &&
    typeof e.message === "string" &&
    e.message.includes(specifier)
  );
}

export async function runArena(
  argv: string[],
  io: { err: (s: string) => void } = { err: (s) => console.error(s) },
  importer: Importer = defaultImporter,
): Promise<number> {
  let mod: Partial<ArenaModule>;
  try {
    // A variable specifier keeps TypeScript from requiring the package at compile time.
    mod = (await importer(ARENA_PACKAGE)) as Partial<ArenaModule>;
  } catch (err) {
    if (isModuleNotFound(err, ARENA_PACKAGE)) {
      io.err(ARENA_MISSING);
      return 2;
    }
    throw err;
  }
  if (typeof mod.cli !== "function") {
    io.err(`${ARENA_PACKAGE} is installed but does not export \`cli(argv: string[]): Promise<number>\`.`);
    return 2;
  }
  return mod.cli(argv);
}
