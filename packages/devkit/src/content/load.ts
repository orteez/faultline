import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkoutTo, existsAt } from "../git.ts";
import { repoRoot } from "../paths.ts";

export type ContentModule = typeof import("@faultline/content");

/**
 * Imports a content package's `src/index.ts` from an arbitrary directory (a temp copy for tests,
 * or a `git archive` of another ref). The directory is copied first so repeated loads after edits
 * never hit Node's ESM module cache.
 */
export async function loadContentFrom(srcDir: string): Promise<ContentModule> {
  const dir = mkdtempSync(join(tmpdir(), "fl-content-"));
  try {
    cpSync(srcDir, dir, { recursive: true });
    return (await import(pathToFileURL(join(dir, "index.ts")).href)) as ContentModule;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Content as it was at a git ref; an empty bundle (CONTENT_VERSION 0) if the package did not exist yet. */
export async function loadContentAt(ref: string, root = repoRoot()): Promise<ContentModule> {
  if (!existsAt(ref, "packages/content/src/index.ts", root)) return EMPTY_CONTENT;
  const tmp = checkoutTo(ref, ["packages/content/src"], root);
  try {
    return await loadContentFrom(join(tmp.dir, "packages/content/src"));
  } finally {
    tmp.cleanup();
  }
}

export const EMPTY_CONTENT = {
  LEADERS: [],
  POWERS: [],
  UNITS: [],
  BUILDINGS: [],
  DISASTERS: [],
  RULES: {},
  DAMAGE_MATRIX: {},
  CONTENT_VERSION: 0,
} as unknown as ContentModule;
