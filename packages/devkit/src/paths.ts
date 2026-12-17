import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root, derived from this file's location (packages/devkit/src → ../../..). */
export function repoRoot(): string {
  const fromFile = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  if (existsSync(join(fromFile, "pnpm-workspace.yaml"))) return fromFile;
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return fromFile;
    dir = up;
  }
}

export const paths = {
  get root() {
    return repoRoot();
  },
  get contentSrc() {
    return join(repoRoot(), "packages/content/src");
  },
  get goldenDir() {
    return join(repoRoot(), "packages/devkit/golden");
  },
  /** Checked-in command scripts the JSON goldens are recorded from (`fl golden create <name>`). */
  get goldenScriptDir() {
    return join(repoRoot(), "packages/devkit/golden/scripts");
  },
};
