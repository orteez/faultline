import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./paths.ts";

export function git(args: readonly string[], cwd = repoRoot()): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Files changed between `base` and the working tree (committed + uncommitted + untracked). */
export function changedFiles(base: string, cwd = repoRoot()): string[] {
  const tracked = git(["diff", "--name-only", base], cwd).split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

/** File contents at `ref`, or undefined if it does not exist there. */
export function showAt(ref: string, path: string, cwd = repoRoot()): string | undefined {
  try {
    return git(["show", `${ref}:${path}`], cwd);
  } catch {
    return undefined;
  }
}

/** True if `path` (file or directory) exists in the tree at `ref`. */
export function existsAt(ref: string, path: string, cwd = repoRoot()): boolean {
  try {
    git(["cat-file", "-e", `${ref}:${path}`], cwd);
    return true;
  } catch {
    return false;
  }
}

export function resolveRef(ref: string, cwd = repoRoot()): string {
  return git(["rev-parse", "--verify", `${ref}^{commit}`], cwd).trim();
}

/** Extracts `paths` at `ref` into a fresh temp dir. Caller must call `cleanup()`. */
export function checkoutTo(ref: string, paths: readonly string[], cwd = repoRoot()): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "fl-ref-"));
  execFileSync("sh", ["-c", `git archive "$0" -- "$@" | tar -x -C "${dir}"`, ref, ...paths], { cwd, stdio: "pipe" });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
