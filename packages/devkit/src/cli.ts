/**
 * `fl` — the Faultline developer CLI. Entry: `main(argv)`; `bin/fl.mjs` is a thin shim.
 * Every command returns an exit code; nothing here calls process.exit.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import * as contentModule from "@faultline/content";
import { CONTENT, CONTENT_VERSION, validate } from "@faultline/content";
import { PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION } from "@faultline/sim";
import { runArena } from "./arena.ts";
import { flagBool, flagInt, flagStr, type ParsedArgs, parseArgs, UsageError } from "./args.ts";
import { BENCH_SCENES, benchFog, benchSim, benchTerraformPath, benchUnits300 } from "./bench.ts";
import { diffContent, hex, renderDiff } from "./content/diff.ts";
import { loadContentAt, loadContentFrom } from "./content/load.ts";
import { SCAFFOLD_KINDS, ScaffoldError, type ScaffoldKind, scaffold } from "./content/scaffold.ts";
import { contentTable, TABLE_NAMES, type TableName } from "./content/tables.ts";
import { resolveRef } from "./git.ts";
import { paths } from "./paths.ts";
import { diffReplays, formatReplayDiff } from "./replay/diff.ts";
import { docToReplay, readFlr, verifyReplay, writeFlr } from "./replay/flr.ts";
import { stringifyReplayDoc } from "./replay/format.ts";
import {
  checkGolden,
  createGolden,
  listGoldenScripts,
  listGoldens,
  loadGoldenSource,
  updateGolden,
} from "./replay/golden.ts";
import { loadReplayFile } from "./replay/load.ts";
import { record } from "./replay/record.ts";
import { runDoc } from "./replay/run.ts";
import { SCENARIOS } from "./replay/scenarios.ts";
import { parseScript } from "./replay/script.ts";
import { formatFromFlags, renderTable, round } from "./table.ts";
import { checkVersions, goProtocolVersion, packageVersions } from "./versions.ts";

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

const consoleIo: Io = { out: (s) => console.info(s), err: (s) => console.error(s) };

/** Built-in scenarios plus the checked-in scripts in packages/devkit/golden/scripts. */
function goldenSourceNames(): string[] {
  return [...Object.keys(SCENARIOS), ...listGoldenScripts(paths.goldenScriptDir)];
}

export const USAGE = `fl — Faultline developer CLI

  fl new <leader|power|unit|building|disaster> <id> [--name "X"] [--faction vanguard|verdant]
         [--role <unitRole>] [--leader <id> --slot 0..3] [--dry-run]
      Scaffold a typed content entry (TODO stats) into packages/content/src and validate.

  fl content table [--only ${TABLE_NAMES.join("|")}] [--md|--csv|--json]
  fl content validate
  fl content diff <gitref> [--md]       What changed in content data, and whether CONTENT_VERSION moved.

  fl replay run <file.json|file.flr> [--ticks N] [--every N] [--json]
  fl replay record --script <commands.json> [--seed N] [--ticks N] [--out file.json|file.flr]
  fl replay diff <a.json|a.flr> <b.json|b.flr|engine-artifact.json> [--json]
  fl replay verify <file.flr> [--map file.fmap] [--json]
      Check versions, map hash, tick 0 and every checkpoint; stops at the first mismatch.
  fl replay dump <file.flr> [--json]    Show what an FLR2 file contains.

  fl golden check [--json]              Re-run packages/devkit/golden/*.json and compare hashes.
  fl golden update [--force]            Re-record expected hashes (after a SIM_VERSION bump).
  fl golden create <name|script.json> [--name X] [--force]
      Record a golden from a built-in scenario or golden/scripts/<name>.json (${goldenSourceNames().join(", ")}).

  fl versions [--json]                  SIM / PROTOCOL / CONTENT versions + package versions.
  fl versions check --base <ref> [--require-changesets]
      Fails if determinism/wire code changed vs <ref> without the matching version bump.

  fl bench sim [--scene default|units300|terraform_path_2tick|fog] [--entities N] [--ticks N] [--edits N] [--seed N] [--json]
      Tick time p50/p95/p99 (budget p95 < 8 ms) or edit→field latency (budget ≤ 2 ticks).

  fl sim <match|batch|sweep|compare> ... [--json]   Fast headless games (forwarded to @faultline/arena).
`;

export async function main(argv: readonly string[], io: Io = consoleIo): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "-h":
      case "--help":
        io.out(USAGE);
        return 0;
      case "new":
        return await cmdNew(parseArgs(rest), io);
      case "content":
        return await cmdContent(parseArgs(rest), io);
      case "replay":
        return cmdReplay(parseArgs(rest), io);
      case "golden":
        return cmdGolden(parseArgs(rest), io);
      case "versions":
        return await cmdVersions(parseArgs(rest), io);
      case "bench":
        return cmdBench(parseArgs(rest), io);
      case "sim":
        // Raw argv: arena owns its own flag parsing.
        return await runArena([...rest], io);
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`fl: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof ScaffoldError || (err as Error).name === "ReplayFormatError") {
      io.err(`fl: ${(err as Error).message}`);
      return 1;
    }
    throw err;
  }
}

// ------------------------------------------------------------------ new

async function cmdNew(a: ParsedArgs, io: Io): Promise<number> {
  const [kind, id] = a.positionals;
  if (!kind || !id) throw new UsageError(`usage: fl new <${SCAFFOLD_KINDS.join("|")}> <id>`);
  if (!(SCAFFOLD_KINDS as readonly string[]).includes(kind)) throw new UsageError(`unknown kind "${kind}"`);
  const slotStr = flagStr(a, "slot");
  const slot = slotStr === undefined ? undefined : Number(slotStr);
  if (slot !== undefined && ![0, 1, 2, 3].includes(slot)) throw new UsageError("--slot must be 0, 1, 2 or 3");
  const contentDir = resolve(flagStr(a, "content-dir") ?? paths.contentSrc);
  const res = await scaffold(kind as ScaffoldKind, id, {
    contentDir,
    name: flagStr(a, "name"),
    faction: flagStr(a, "faction") as never,
    role: flagStr(a, "role") as never,
    leader: flagStr(a, "leader"),
    slot: slot as 0 | 1 | 2 | 3 | undefined,
    dryRun: flagBool(a, "dry-run"),
  });
  const verb = flagBool(a, "dry-run") ? "Would add" : "Added";
  io.out(`${verb} ${kind} ${res.ids.join(", ")}:`);
  for (const [where, text] of Object.entries(res.snippets)) io.out(`\n--- ${where}\n${text}`);
  if (!flagBool(a, "dry-run")) {
    if (res.newProblems.length) {
      io.out(
        `\nContent validation: ${res.newProblems.length} new problem(s) — expected for placeholders, fix before merging:`,
      );
      for (const p of res.newProblems) io.out(`  - ${p}`);
    } else io.out("\nContent validation: OK (no new problems).");
  }
  io.out("\nNext steps:");
  res.nextSteps.forEach((s, i) => {
    io.out(`  ${i + 1}. ${s}`);
  });
  return 0;
}

// ------------------------------------------------------------------ content

async function cmdContent(a: ParsedArgs, io: Io): Promise<number> {
  const [sub, ...pos] = a.positionals;
  switch (sub) {
    case "table": {
      const only = flagStr(a, "only");
      if (only !== undefined && !(TABLE_NAMES as readonly string[]).includes(only))
        throw new UsageError(`--only must be one of ${TABLE_NAMES.join(", ")}`);
      const fmt = formatFromFlags(a.flags);
      const c = contentModule;
      const names = only ? [only as TableName] : [...TABLE_NAMES];
      const tables = names.map((n) => contentTable(c, n));
      if (fmt === "json") {
        io.out(
          JSON.stringify(
            Object.fromEntries(names.map((n, i) => [n, JSON.parse(renderTable(tables[i], "json"))])),
            null,
            2,
          ),
        );
      } else {
        io.out(
          tables
            .map((t) => renderTable(fmt === "csv" ? { ...t, title: undefined } : t, fmt))
            .join(fmt === "csv" ? "\n\n" : "\n\n"),
        );
      }
      return 0;
    }
    case "validate": {
      const problems = validate(CONTENT);
      if (problems.length === 0) {
        io.out(`content OK (CONTENT_VERSION ${hex(CONTENT_VERSION)})`);
        return 0;
      }
      io.err(`${problems.length} content problem(s):`);
      for (const p of problems) io.err(`  - ${p}`);
      return 1;
    }
    case "diff": {
      const ref = pos[0];
      if (!ref) throw new UsageError("usage: fl content diff <gitref> [--md]");
      resolveRef(ref);
      const before = await loadContentAt(ref);
      const after = await loadContentFrom(paths.contentSrc);
      const d = diffContent(before, after);
      io.out(flagBool(a, "json") ? JSON.stringify(d, null, 2) : renderDiff(d, flagBool(a, "md"), ref));
      return 0;
    }
    default:
      throw new UsageError("usage: fl content <table|validate|diff> ...");
  }
}

// ------------------------------------------------------------------ replay

function cmdReplay(a: ParsedArgs, io: Io): number {
  const [sub, file] = a.positionals;
  switch (sub) {
    case "run": {
      if (!file) throw new UsageError("usage: fl replay run <file> [--ticks N] [--every N]");
      const doc = loadReplayFile(file);
      const ticks = flagInt(a, "ticks", doc.ticks);
      const every = flagInt(a, "every", doc.hashInterval);
      if (every <= 0 || ticks < 0) throw new UsageError("--ticks must be >= 0 and --every > 0");
      const json = flagBool(a, "json");
      if (!json) {
        io.out(
          `${doc.name}: seed ${doc.seed}, ${doc.config.width}x${doc.config.height}, ${doc.config.players} players, ${ticks} ticks`,
        );
        io.out(
          `  recorded with sim ${doc.versions.sim} / protocol ${doc.versions.protocol} / content ${hex(doc.versions.content)}`,
        );
        if (doc.versions.sim !== SIM_VERSION)
          io.out(
            `  WARNING: replay SIM_VERSION ${doc.versions.sim} != current ${SIM_VERSION}; hashes are not expected to match`,
          );
      }
      const expected = new Map(doc.checkpoints.map((c) => [c.tick, c.hash]));
      let mismatches = 0;
      const res = runDoc(doc, {
        ticks,
        every,
        onCheckpoint: (c) => {
          const exp = expected.get(c.tick);
          const mark = exp === undefined ? "" : exp === c.hash ? "  ok" : `  MISMATCH (expected ${hex(exp)})`;
          if (exp !== undefined && exp !== c.hash) mismatches++;
          if (!json) io.out(`  tick ${String(c.tick).padStart(6)}  ${hex(c.hash)}${mark}`);
        },
      });
      if (json) {
        io.out(
          JSON.stringify(
            {
              name: doc.name,
              ticks: res.ticks,
              finalHash: hex(res.finalHash),
              ticksPerSec: Math.round(res.ticksPerSec),
              mismatches,
              checkpoints: res.checkpoints.map((c) => ({ tick: c.tick, hash: hex(c.hash) })),
            },
            null,
            2,
          ),
        );
      } else {
        io.out(`final  tick ${res.ticks}  hash ${hex(res.finalHash)}`);
        io.out(
          `speed  ${Math.round(res.ticksPerSec)} ticks/s (${round(res.elapsedMs, 1)} ms wall, ${round(res.ticksPerSec / 20, 1)}x real time)`,
        );
        if (mismatches) io.out(`${mismatches} checkpoint(s) differ from the recorded hashes`);
      }
      return mismatches ? 1 : 0;
    }
    case "record": {
      const scriptPath = flagStr(a, "script");
      if (!scriptPath)
        throw new UsageError("usage: fl replay record --script <commands.json> [--seed N] [--ticks N] [--out file]");
      const script = parseScript(JSON.parse(readFileSync(scriptPath, "utf8")));
      const seedStr = flagStr(a, "seed");
      const doc = record(script, {
        seed: seedStr === undefined ? undefined : flagInt(a, "seed", 0),
        ticks: flagStr(a, "ticks") === undefined ? undefined : flagInt(a, "ticks", 0),
        name:
          flagStr(a, "name") ??
          (flagStr(a, "out") ? basename(flagStr(a, "out") as string).replace(/\.(json|flr)$/, "") : undefined),
      });
      const out = flagStr(a, "out");
      if (out) {
        writeFileSync(out, out.endsWith(".flr") ? writeFlr(docToReplay(doc)) : stringifyReplayDoc(doc));
        const last = doc.checkpoints[doc.checkpoints.length - 1];
        io.out(`recorded ${doc.ticks} ticks (${doc.commands.length} turns) → ${out}; final hash ${hex(last.hash)}`);
      } else io.out(stringifyReplayDoc(doc));
      return 0;
    }
    case "diff": {
      const fileB = a.positionals[2];
      if (!file || !fileB) throw new UsageError("usage: fl replay diff <a> <b> [--json]");
      const res = diffReplays(file, fileB);
      io.out(flagBool(a, "json") ? JSON.stringify(res, null, 2) : formatReplayDiff(res));
      return res.identical ? 0 : 1;
    }
    case "verify": {
      if (!file) throw new UsageError("usage: fl replay verify <file.flr> [--map file.fmap] [--json]");
      const mapPath = flagStr(a, "map");
      const verdict = verifyReplay(readFlr(readFileSync(file), basename(file)), {
        map: mapPath === undefined ? undefined : readFileSync(mapPath),
      });
      if (flagBool(a, "json")) io.out(JSON.stringify(verdict, null, 2));
      else if (verdict.ok)
        io.out(
          `OK  ${verdict.ticks} ticks, ${verdict.checkpoints} checkpoints match; final hash ${hex(verdict.finalHash)}`,
        );
      else io.out(`FAIL  ${verdict.message}`);
      return verdict.ok ? 0 : 1;
    }
    case "dump": {
      if (!file) throw new UsageError("usage: fl replay dump <file.flr> [--json]");
      const replay = readFlr(readFileSync(file), basename(file));
      const map = replay.map ? { bytes: replay.map.length } : null;
      if (flagBool(a, "json")) io.out(JSON.stringify({ ...replay, map }, null, 2));
      else {
        const d = replay.descriptor;
        io.out(`${basename(file)}: FLR2, match ${d.matchId}, ${d.mode} on ${d.map.id} (${hex(d.map.hash)})`);
        io.out(
          `  sim ${d.versions.sim} / protocol ${d.versions.protocol} / content ${hex(d.versions.content)}, seed ${d.seed}`,
        );
        for (const s of d.slots) {
          const name = replay.names.find((n) => n.slot === s.slot)?.name;
          io.out(
            `  slot ${s.slot}  team ${s.team}  ${s.leader}  ${s.bot ?? s.controller}${name === undefined ? "" : `  ${JSON.stringify(name)}`}`,
          );
        }
        io.out(`  ${replay.endTick} ticks, ${replay.turns.length} turns, ${replay.checkpoints.length} checkpoints`);
        io.out(
          `  result ${replay.result}, winner team ${replay.winnerTeam}, final hash ${hex(replay.finalHash)}${map ? `, embedded map ${map.bytes} B` : ""}`,
        );
      }
      return 0;
    }
    default:
      throw new UsageError("usage: fl replay <run|record|diff|verify|dump> ...");
  }
}

// ------------------------------------------------------------------ golden

function cmdGolden(a: ParsedArgs, io: Io): number {
  const [sub, arg] = a.positionals;
  const dir = resolve(flagStr(a, "dir") ?? paths.goldenDir);
  switch (sub) {
    case "check": {
      const goldens = listGoldens(dir);
      if (goldens.length === 0) {
        io.err(`no golden replays in ${dir} (create some with \`pnpm fl golden create <scenario>\`)`);
        return 1;
      }
      const results = goldens.map(checkGolden);
      if (flagBool(a, "json")) io.out(JSON.stringify(results, null, 2));
      else
        for (const r of results)
          io.out(
            `${r.ok ? "PASS" : "FAIL"}  ${r.file}${r.ok ? `  (${Math.round(r.ticksPerSec)} ticks/s)` : `\n  ${r.message}`}`,
          );
      const failed = results.filter((r) => !r.ok).length;
      io.out(
        failed
          ? `${failed}/${results.length} golden replay(s) FAILED`
          : `all ${results.length} golden replays match (SIM_VERSION ${SIM_VERSION})`,
      );
      return failed ? 1 : 0;
    }
    case "update": {
      const goldens = listGoldens(dir);
      let refused = 0;
      for (const g of goldens) {
        const r = updateGolden(g, flagBool(a, "force"));
        if (r.status === "refused") refused++;
        io.out(`${r.status.toUpperCase().padEnd(9)} ${r.file}: ${r.message}`);
      }
      return refused ? 1 : 0;
    }
    case "create": {
      if (!arg)
        throw new UsageError(`usage: fl golden create <${goldenSourceNames().join("|")}|script.json> [--name X]`);
      const script = loadGoldenSource(arg, paths.goldenScriptDir);
      const name = flagStr(a, "name") ?? script.name ?? arg.replace(/\.json$/, "");
      const path = createGolden(dir, script, name, flagBool(a, "force"));
      io.out(`created ${path}`);
      return 0;
    }
    default:
      throw new UsageError("usage: fl golden <check|update|create> ...");
  }
}

// ------------------------------------------------------------------ versions

async function cmdVersions(a: ParsedArgs, io: Io): Promise<number> {
  const root = paths.root;
  if (a.positionals[0] === "check") {
    const base = flagStr(a, "base");
    if (!base) throw new UsageError("usage: fl versions check --base <ref>");
    resolveRef(base, root);
    const lines = await checkVersions({ root, base, requireChangesets: flagBool(a, "require-changesets") });
    if (flagBool(a, "json")) io.out(JSON.stringify(lines, null, 2));
    else for (const l of lines) io.out(`${l.verdict.padEnd(4)}  ${l.check}: ${l.detail}`);
    return lines.some((l) => l.verdict === "FAIL") ? 1 : 0;
  }
  if (a.positionals.length) throw new UsageError("usage: fl versions [check --base <ref>]");
  const go = goProtocolVersion(root);
  const pkgs = packageVersions(root);
  if (flagBool(a, "json")) {
    io.out(
      JSON.stringify(
        {
          sim: SIM_VERSION,
          protocol: PROTOCOL_VERSION,
          protocolGo: go ?? null,
          content: CONTENT_VERSION,
          contentHex: hex(CONTENT_VERSION),
          packages: pkgs,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  io.out(`SIM_VERSION       ${SIM_VERSION}`);
  io.out(
    `PROTOCOL_VERSION  ${PROTOCOL_VERSION}${go === undefined ? "" : go === PROTOCOL_VERSION ? " (Go mirror agrees)" : ` (Go mirror: ${go} — MISMATCH)`}`,
  );
  io.out(`CONTENT_VERSION   ${hex(CONTENT_VERSION)}`);
  io.out("");
  io.out(
    renderTable(
      { columns: ["package", "version", "path"], rows: pkgs.map((p) => [p.name, p.version, p.path]) },
      "text",
    ),
  );
  return 0;
}

// ------------------------------------------------------------------ bench

function cmdBench(a: ParsedArgs, io: Io): number {
  if (a.positionals[0] !== "sim")
    throw new UsageError(`usage: fl bench sim [--scene ${BENCH_SCENES.join("|")}] [--entities N] [--ticks N] [--json]`);
  const scene = flagStr(a, "scene") ?? "default";
  if (!(BENCH_SCENES as readonly string[]).includes(scene))
    throw new UsageError(`--scene must be one of ${BENCH_SCENES.join(", ")}`);
  if (scene === "terraform_path_2tick") {
    const r = benchTerraformPath({
      edits: flagInt(a, "edits", 20),
      seed: flagInt(a, "seed", 7),
    });
    if (flagBool(a, "json")) io.out(JSON.stringify(r, null, 2));
    else {
      const ms = (n: number) => `${round(n, 3)} ms`;
      io.out(`sim bench (${r.scene}): ${r.edits} edits (SIM_VERSION ${SIM_VERSION})`);
      io.out(
        `  edit→field ticks: p50 ${r.editToFieldTicksP50}  p95 ${r.editToFieldTicksP95}  max ${r.editToFieldTicksMax}`,
      );
      io.out(`  step time: p50 ${ms(r.stepMsP50)}  p95 ${ms(r.stepMsP95)}`);
      io.out(`  budget (v0.1 gate): p95 ≤ ${r.budgetTicks} ticks → ${r.pass ? "PASS" : "FAIL"}`);
    }
    return r.pass ? 0 : 1;
  }
  if (scene === "fog") {
    const r = benchFog({
      entities: flagInt(a, "entities", 400),
      ticks: flagInt(a, "ticks", 1000),
      seed: flagInt(a, "seed", 1),
      players: flagInt(a, "players", 2),
    });
    if (flagBool(a, "json")) io.out(JSON.stringify(r, null, 2));
    else {
      const ms = (n: number) => `${round(n, 3)} ms`;
      io.out(
        `sim bench (fog): 256×256, ${r.entities} entities (${r.entitiesEnd} alive at end), ${r.ticks} ticks (SIM_VERSION ${SIM_VERSION})`,
      );
      io.out(
        `  visibility update: mean ${ms(r.updateMeanMs)}  p95 ${ms(r.updateP95Ms)}  max ${ms(r.updateMaxMs)}  amortised ${ms(r.amortizedMs)}/tick`,
      );
      io.out(`  tick: p50 ${ms(r.tickP50)}  p95 ${ms(r.tickP95)}  max ${ms(r.tickMax)}`);
      io.out(
        `  budget (ADR-0033): amortised ≤ ${r.budgetAvgMs} ms, update p95 ≤ ${r.budgetUpdateMs} ms, tick p95 < ${r.budgetMs} ms → ${r.pass ? "PASS" : "FAIL"}`,
      );
    }
    return r.pass ? 0 : 1;
  }
  const r =
    scene === "units300"
      ? benchUnits300({
          ticks: flagInt(a, "ticks", 1000),
          seed: flagInt(a, "seed", 1),
          players: flagInt(a, "players", 2),
        })
      : benchSim({
          entities: flagInt(a, "entities", 400),
          ticks: flagInt(a, "ticks", 1000),
          seed: flagInt(a, "seed", 1),
          players: flagInt(a, "players", 2),
        });
  if (flagBool(a, "json")) io.out(JSON.stringify(r, null, 2));
  else {
    const ms = (n: number) => `${round(n, 3)} ms`;
    io.out(
      `sim bench (${r.scene}): ${r.entities} entities (${r.entitiesEnd} alive at end), ${r.ticks} ticks (SIM_VERSION ${SIM_VERSION})`,
    );
    io.out(`  p50 ${ms(r.p50)}  p95 ${ms(r.p95)}  p99 ${ms(r.p99)}  max ${ms(r.max)}  mean ${ms(r.mean)}`);
    io.out(`  ${Math.round(r.ticksPerSec)} ticks/s`);
    io.out(`  budget (ADR-0015): p95 < ${r.budgetMs} ms → ${r.pass ? "PASS" : "FAIL"}`);
  }
  return r.pass ? 0 : 1;
}
