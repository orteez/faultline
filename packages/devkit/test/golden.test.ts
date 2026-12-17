/**
 * Determinism guard (ADR-0013): every golden replay in packages/devkit/golden must reproduce its
 * recorded state hashes. If this fails after a sim change, bump SIM_VERSION and run
 * `pnpm fl golden update` in the same PR.
 */
import { describe, expect, it } from "vitest";
import { paths } from "../src/paths.ts";
import { checkGolden, listGoldenScripts, listGoldens, loadGoldenSource } from "../src/replay/golden.ts";
import { record } from "../src/replay/record.ts";
import { SCENARIOS } from "../src/replay/scenarios.ts";

const goldens = listGoldens(paths.goldenDir);
const scripts = listGoldenScripts(paths.goldenScriptDir);
/** Every durable golden source: built-in scenarios plus checked-in scripts. */
const sources = [...Object.keys(SCENARIOS), ...scripts];
/**
 * Recorded before SIM_VERSION 2 moved the start layout: their stored commands still replay
 * deterministically, but no longer equal a fresh resolve of their scenario's sugar. Remove an entry
 * once that golden is re-created (`pnpm fl golden create <name> --force`) in a sim-change PR.
 */
const DRIFTED = new Set(["terraform-spam", "mass-move", "ffa-4p"]);

/** FL-032 acceptance: the corpus covers these scenarios. */
const REQUIRED = ["combat", "ffa-4p", "mass-move", "rebuild-storm", "rejection", "terraform-spam"];

describe("golden replays", () => {
  it("corpus exists", () => {
    expect(goldens.length).toBeGreaterThanOrEqual(3);
  });

  it("corpus covers terraform spam, mass move, combat, rejection and rebuild storm", () => {
    const names = goldens.map((g) => g.doc.name);
    for (const n of REQUIRED) expect(names).toContain(n);
  });

  it.each(goldens.map((g) => [g.file, g] as const))("%s reproduces its recorded hashes", (_file, g) => {
    const r = checkGolden(g);
    if (!r.ok) throw new Error(r.message);
  });
});

describe("golden sources (scenarios.ts + packages/devkit/golden/scripts)", () => {
  it("every required golden has a source it can be re-recorded from", () => {
    expect(sources).toEqual(expect.arrayContaining(REQUIRED));
  });

  // A source and its golden must agree, so `pnpm fl golden create <name> --force` re-records the same
  // replay. If this fails, the script was edited without re-recording (or the starting layout moved).
  it.each(sources.filter((n) => !DRIFTED.has(n)))("source %s matches its golden", (name) => {
    const g = goldens.find((x) => x.file === `${name}.json`);
    if (!g) throw new Error(`no golden for source ${name}: run \`pnpm fl golden create ${name}\``);
    const fresh = record(loadGoldenSource(name, paths.goldenScriptDir), { name });
    const pick = (d: typeof g.doc) => ({
      name: d.name,
      description: d.description,
      seed: d.seed,
      mode: d.mode,
      ticks: d.ticks,
      config: d.config,
      commands: d.commands,
    });
    expect(pick(g.doc), `re-record with \`pnpm fl golden create ${name} --force\``).toEqual(pick(fresh));
  });
});
