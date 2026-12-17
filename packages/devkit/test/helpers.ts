import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Io } from "../src/cli.ts";

export const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const CONTENT_SRC = join(ROOT, "packages/content/src");

/** Temp copy of packages/content/src: scaffold tests never touch the real files. */
export function tempContent(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "fl-test-content-"));
  cpSync(CONTENT_SRC, dir, { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Snapshot of every file under `dir` (to prove a directory was not modified). */
export function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

export function captureIo(): Io & { stdout: string[]; stderr: string[]; text(): string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
    text: () => [...stdout, ...stderr].join("\n"),
  };
}
