/**
 * `fl versions` / `fl versions check --base <ref>` — the ADR-0013 version-triple guard.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTENT_VERSION } from "@faultline/content";
import { PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION } from "@faultline/sim";
import { hex } from "./content/diff.ts";
import { loadContentAt } from "./content/load.ts";
import { changedFiles, git, showAt } from "./git.ts";
import { parseReplayDoc } from "./replay/format.ts";
import { normalizeSource } from "./strip.ts";

export interface PackageVersion {
  name: string;
  path: string;
  version: string;
}

export function packageVersions(root: string): PackageVersion[] {
  const out: PackageVersion[] = [];
  const read = (dir: string) => {
    const pj = join(root, dir, "package.json");
    if (!existsSync(pj)) return;
    const j = JSON.parse(readFileSync(pj, "utf8")) as { name?: string; version?: string };
    out.push({ name: j.name ?? dir, path: dir || ".", version: j.version ?? "-" });
  };
  read("");
  for (const group of ["apps", "packages"]) {
    const g = join(root, group);
    if (!existsSync(g)) continue;
    for (const d of readdirSync(g).sort()) read(`${group}/${d}`);
  }
  return out;
}

export const GO_PROTOCOL_FILE = "server/internal/protocol/protocol.go";
export const SIM_CONSTANTS_FILE = "packages/sim/src/constants.ts";
/** Where SIM_VERSION may live (ADR-0013 names version.ts; v0.1 keeps it in constants.ts). First hit wins. */
export const SIM_VERSION_FILES = [SIM_CONSTANTS_FILE, "packages/sim/src/version.ts"] as const;
export const GOLDEN_DIR = "packages/devkit/golden";
export const PROTOCOL_VERSION_FILE = "packages/protocol/src/version.ts";
export const GO_CONTROL_FILE = "server/internal/protocol/control.go";
export const TS_CONTROL_FILE = "packages/protocol/src/control.ts";
export const CONTROL_VECTORS_FILE = "server/internal/protocol/testdata/control.json";
const CONTROL_VECTORS_TEST = "server/internal/protocol/contract_test.go";

export const readSimVersion = (src: string | undefined) => num(src, /export const SIM_VERSION\s*=\s*(\d+)/);
export const readProtocolVersion = (src: string | undefined) => num(src, /export const PROTOCOL_VERSION\s*=\s*(\d+)/);
export const readGoProtocolVersion = (src: string | undefined) => num(src, /const ProtocolVersion\s*=\s*(\d+)/);

function num(src: string | undefined, re: RegExp): number | undefined {
  const m = src ? re.exec(src) : null;
  return m ? Number(m[1]) : undefined;
}

export function goProtocolVersion(root: string): number | undefined {
  const p = join(root, GO_PROTOCOL_FILE);
  return existsSync(p) ? readGoProtocolVersion(readFileSync(p, "utf8")) : undefined;
}

export function currentTriple() {
  return { sim: SIM_VERSION, protocol: PROTOCOL_VERSION, content: CONTENT_VERSION };
}

// ------------------------------------------------------------------ check

/**
 * Files whose code decides simulation results. `snapshot.ts` (render layout) and the worker host (incl. the loopback relay) are excluded.
 * Content DATA is not listed: it is versioned by CONTENT_VERSION (a hash, ADR-0012/0013), which replays and
 * goldens record alongside SIM_VERSION, so a balance tweak needs no SIM_VERSION bump.
 */
export function isSimSource(f: string): boolean {
  if (/^packages\/fixed\/src\/.+\.ts$/.test(f)) return true;
  if (/^packages\/sim\/src\/.+\.ts$/.test(f))
    return !/^packages\/sim\/src\/(worker|worker-protocol|loopback|snapshot|dump)\.ts$/.test(f);
  return false;
}

export function isWireSource(f: string): boolean {
  if (/^packages\/protocol\/src\/(commands|messages)\.ts$/.test(f) || f === TS_CONTROL_FILE) return true;
  // FLR2 is a file format with its own formatVersion (ADR-0027), not wire bytes.
  if (f === "server/internal/protocol/replay.go") return false;
  return /^server\/internal\/protocol\/[^/]+\.go$/.test(f) && !f.endsWith("_test.go");
}

/** Declares, in a commit's trailers, that no wire byte changed (ADR-0013 §2 (b)). */
export const WIRE_UNCHANGED_TRAILER = "Wire-Format: unchanged";
/** Declares a new relay → client JSON type that older clients ignore (ADR-0013 §2 (c)). */
export const WIRE_IGNORABLE_TRAILER = "Wire-Format: ignorable-message";

/** The wire files each trailer can cover in a commit that touches them. */
const TRAILER_FILES: Record<string, readonly string[]> = {
  [WIRE_UNCHANGED_TRAILER]: [GO_PROTOCOL_FILE, GO_CONTROL_FILE, TS_CONTROL_FILE],
  [WIRE_IGNORABLE_TRAILER]: [GO_CONTROL_FILE, TS_CONTROL_FILE],
};

/** The tests and vectors that prove the codecs' bytes. */
export function isWireProof(f: string): boolean {
  if (f === "packages/protocol/test/contract.test.ts") return true;
  return /^server\/internal\/protocol\/(testdata\/.+|golden_test\.go|contract_test\.go)$/.test(f);
}

interface ControlVector {
  name: string;
  json: string;
}
interface ControlVectors {
  protocolVersion: number;
  valid: ControlVector[];
  invalid: ControlVector[];
}

/** True if every old vector is still there as it was, and each added one has a type no valid vector had before. */
function onlyAddsNewTypes(before: string, after: string): boolean {
  const typeOf = (v: ControlVector) => (JSON.parse(v.json) as { type?: unknown } | null)?.type;
  try {
    const a = JSON.parse(before) as ControlVectors;
    const b = JSON.parse(after) as ControlVectors;
    if (a.protocolVersion !== b.protocolVersion) return false;
    const oldTypes = new Set(a.valid.map(typeOf));
    return (["valid", "invalid"] as const).every((list) => {
      const added = [...b[list]];
      for (const v of a[list]) {
        const i = added.findIndex((w) => w.name === v.name && w.json === v.json);
        if (i < 0) return false;
        added.splice(i, 1);
      }
      return added.every((v) => {
        const type = typeOf(v);
        return typeof type === "string" && !oldTypes.has(type);
      });
    });
  } catch {
    return false; // a vector file or a vector that cannot be read proves nothing
  }
}

/**
 * ADR-0013 §2: some wire changes need no bump. Each commit that touches a wire file must carry a trailer that covers the
 * wire files it touches, and the proof must hold: CI's Go and TS jobs then check the bytes against the old vectors.
 * Returns the trailers used, or undefined if the change is not exempt.
 */
function wireExemption(
  root: string,
  base: string,
  changed: readonly string[],
  wire: readonly string[],
): string[] | undefined {
  if (!wire.length) return undefined;
  // An uncommitted edit has declared nothing.
  if (git(["status", "--porcelain", "--", ...wire], root).trim()) return undefined;
  const commits = git(["rev-list", "--no-merges", `${base}..HEAD`, "--", ...wire], root)
    .split("\n")
    .filter(Boolean);
  if (!commits.length) return undefined;
  const used = new Set<string>();
  for (const c of commits) {
    const trailers = git(["show", "-s", "--format=%(trailers:only,unfold)", c], root)
      .split("\n")
      .filter((t) => Object.hasOwn(TRAILER_FILES, t));
    const covered = new Set(trailers.flatMap((t) => TRAILER_FILES[t] ?? []));
    const touched = git(["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", c, "--", ...wire], root)
      .split("\n")
      .filter(Boolean);
    if (!touched.every((f) => covered.has(f))) return undefined;
    for (const t of trailers) used.add(t);
  }
  const proof = changed.filter(isWireProof);
  if (used.has(WIRE_IGNORABLE_TRAILER)) {
    if (proof.some((f) => f !== CONTROL_VECTORS_FILE && f !== CONTROL_VECTORS_TEST)) return undefined;
    if (proof.includes(CONTROL_VECTORS_FILE)) {
      const before = showAt(base, CONTROL_VECTORS_FILE, root);
      const p = join(root, CONTROL_VECTORS_FILE);
      if (before === undefined || !existsSync(p) || !onlyAddsNewTypes(before, readFileSync(p, "utf8")))
        return undefined;
    }
  } else if (proof.length) return undefined;
  return [...used].sort();
}

export type Verdict = "PASS" | "FAIL" | "WARN" | "INFO";

export interface CheckLine {
  check: string;
  verdict: Verdict;
  detail: string;
}

export interface CheckOptions {
  root: string;
  base: string;
  /** Fail (instead of warn) when a package changed without a changeset. */
  requireChangesets?: boolean;
}

function codeChanged(root: string, base: string, files: readonly string[]): string[] {
  return files.filter((f) => {
    const before = showAt(base, f, root);
    const p = join(root, f);
    const after = existsSync(p) ? readFileSync(p, "utf8") : undefined;
    if (before === undefined || after === undefined) return true;
    return normalizeSource(before) !== normalizeSource(after);
  });
}

export async function checkVersions(o: CheckOptions): Promise<CheckLine[]> {
  const { root, base } = o;
  const lines: CheckLine[] = [];
  const changed = changedFiles(base, root);

  // --- SIM_VERSION
  let simBase: number | undefined;
  for (const f of SIM_VERSION_FILES) simBase ??= readSimVersion(showAt(base, f, root));
  const simTouched = changed.filter((f) => isSimSource(f));
  const simCode = codeChanged(root, base, simTouched);
  const simBumped = simBase !== undefined && SIM_VERSION !== simBase;
  if (simBase === undefined)
    lines.push({ check: "SIM_VERSION", verdict: "PASS", detail: `${SIM_VERSION} (introduced since ${base})` });
  else if (SIM_VERSION < simBase)
    lines.push({ check: "SIM_VERSION", verdict: "FAIL", detail: `went backwards (${simBase} → ${SIM_VERSION})` });
  else if (simCode.length && !simBumped)
    lines.push({
      check: "SIM_VERSION",
      verdict: "FAIL",
      detail: `sim/fixed code changed but SIM_VERSION is still ${SIM_VERSION}. Bump it in ${SIM_CONSTANTS_FILE} and run \`pnpm fl golden update\` — or, if results cannot change, prove it: \`pnpm fl golden check\` passes and say so in the PR (label sim-safe).\n      changed: ${simCode.join(", ")}`,
    });
  else
    lines.push({
      check: "SIM_VERSION",
      verdict: "PASS",
      detail: simBumped
        ? `bumped ${simBase} → ${SIM_VERSION}`
        : `${SIM_VERSION} (no determinism-relevant code changes${simTouched.length ? `; ${simTouched.length} comment/format-only` : ""})`,
    });

  // --- Golden replays edited without a bump
  const goldens = changed.filter((f) => /^packages\/devkit\/golden\/.+\.json$/.test(f));
  const rebaselined: string[] = [];
  for (const f of goldens) {
    const before = showAt(base, f, root);
    const p = join(root, f);
    if (!before || !existsSync(p)) continue;
    const a = parseReplayDoc(JSON.parse(before), f);
    const b = parseReplayDoc(JSON.parse(readFileSync(p, "utf8")), f);
    const sameInputs =
      a.seed === b.seed &&
      a.ticks === b.ticks &&
      JSON.stringify(a.config) === JSON.stringify(b.config) &&
      JSON.stringify(a.commands) === JSON.stringify(b.commands);
    const contentMoved = a.versions.content !== b.versions.content;
    if (sameInputs && !contentMoved && JSON.stringify(a.checkpoints) !== JSON.stringify(b.checkpoints))
      rebaselined.push(f);
  }
  if (rebaselined.length && !simBumped)
    lines.push({
      check: "golden replays",
      verdict: "FAIL",
      detail: `expected hashes changed for unchanged inputs (same SIM_VERSION and CONTENT_VERSION): ${rebaselined.join(", ")}`,
    });
  else
    lines.push({
      check: "golden replays",
      verdict: "PASS",
      detail: goldens.length ? `${goldens.length} golden file(s) changed consistently` : "unchanged",
    });

  // --- PROTOCOL_VERSION (TS + Go mirror)
  const protoBase = readProtocolVersion(showAt(base, PROTOCOL_VERSION_FILE, root));
  const goNow = goProtocolVersion(root);
  const wire = codeChanged(
    root,
    base,
    changed.filter((f) => isWireSource(f)),
  );
  const protoBumped = protoBase !== undefined && PROTOCOL_VERSION !== protoBase;
  const exempt = protoBumped ? undefined : wireExemption(root, base, changed, wire);
  if (protoBase === undefined)
    lines.push({
      check: "PROTOCOL_VERSION",
      verdict: "PASS",
      detail: `${PROTOCOL_VERSION} (introduced since ${base})`,
    });
  else if (goNow !== undefined && goNow !== PROTOCOL_VERSION)
    lines.push({
      check: "PROTOCOL_VERSION",
      verdict: "FAIL",
      detail: `TS (${PROTOCOL_VERSION}) and Go mirror (${goNow}, ${GO_PROTOCOL_FILE}) disagree`,
    });
  else if (exempt)
    lines.push({
      check: "PROTOCOL_VERSION",
      verdict: "PASS",
      detail: `${PROTOCOL_VERSION} (${wire.join(", ")} changed; the commits declare ${exempt.map((t) => `"${t}"`).join(" and ")} and the old vectors are kept)`,
    });
  else if (wire.length && !protoBumped)
    lines.push({
      check: "PROTOCOL_VERSION",
      verdict: "FAIL",
      detail: `wire-affecting files changed but PROTOCOL_VERSION is still ${PROTOCOL_VERSION}; bump it in ${PROTOCOL_VERSION_FILE} AND ${GO_PROTOCOL_FILE}, then regenerate golden vectors. For a change that old and new peers both survive, see ADR-0013 §2 for the "${WIRE_UNCHANGED_TRAILER}" and "${WIRE_IGNORABLE_TRAILER}" commit trailers.\n      changed: ${wire.join(", ")}`,
    });
  else
    lines.push({
      check: "PROTOCOL_VERSION",
      verdict: "PASS",
      detail: protoBumped ? `bumped ${protoBase} → ${PROTOCOL_VERSION} (TS = Go)` : `${PROTOCOL_VERSION} (TS = Go)`,
    });
  if (protoBase !== undefined && changed.includes("packages/protocol/WIRE.md") && !protoBumped)
    lines.push({
      check: "WIRE.md",
      verdict: "WARN",
      detail: "WIRE.md changed without a PROTOCOL_VERSION bump — fine for wording, not for layout changes",
    });

  // --- CONTENT_VERSION (generated hash)
  const contentTouched = changed.filter((f) => /^packages\/content\/src\//.test(f));
  if (contentTouched.length) {
    const before = await loadContentAt(base, root);
    const moved = before.CONTENT_VERSION !== CONTENT_VERSION;
    lines.push({
      check: "CONTENT_VERSION",
      verdict: "INFO",
      detail: moved
        ? `${hex(before.CONTENT_VERSION)} → ${hex(CONTENT_VERSION)} (content data changed; see \`pnpm fl content diff ${base}\`)`
        : `${hex(CONTENT_VERSION)} unchanged (code-only content changes)`,
    });
    if (moved) {
      changesetCheck(root, base, changed, "@faultline/content", o.requireChangesets ?? false, lines);
      const stale = goldenFiles(root).filter((g) => g.content !== CONTENT_VERSION);
      if (stale.length)
        lines.push({
          check: "golden replays",
          verdict: "FAIL",
          detail: `content changed but ${stale.length} golden(s) still record CONTENT_VERSION ${stale
            .map((g) => `${hex(g.content)} (${g.file})`)
            .join(", ")}; run \`pnpm fl golden update\` and commit the result`,
        });
    }
  } else
    lines.push({ check: "CONTENT_VERSION", verdict: "PASS", detail: `${hex(CONTENT_VERSION)} (content untouched)` });

  // Generated constant (ADR-0012 plans version.gen.ts) must not be stale.
  const gen = join(root, "packages/content/src/version.gen.ts");
  if (existsSync(gen)) {
    const m = /CONTENT_VERSION\s*=\s*(0x[0-9a-fA-F]+|\d+)/.exec(readFileSync(gen, "utf8"));
    if (m && Number(m[1]) >>> 0 !== CONTENT_VERSION)
      lines.push({
        check: "version.gen.ts",
        verdict: "FAIL",
        detail: "stale generated CONTENT_VERSION — regenerate it",
      });
  }
  return lines;
}

function goldenFiles(root: string): { file: string; content: number }[] {
  const dir = join(root, GOLDEN_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({
      file: f,
      content: parseReplayDoc(JSON.parse(readFileSync(join(dir, f), "utf8")), f).versions.content,
    }));
}

function changesetCheck(
  root: string,
  base: string,
  changed: readonly string[],
  pkg: string,
  required: boolean,
  lines: CheckLine[],
): void {
  const added = changed.filter((f) => /^\.changeset\/.+\.md$/.test(f) && showAt(base, f, root) === undefined);
  const has = added.some((f) => {
    const p = join(root, f);
    return existsSync(p) && readFileSync(p, "utf8").includes(pkg);
  });
  if (!has)
    lines.push({
      check: "changeset",
      verdict: required ? "FAIL" : "WARN",
      detail: `${pkg} changed but no new .changeset/*.md mentions it (run \`pnpm changeset\`)`,
    });
}
