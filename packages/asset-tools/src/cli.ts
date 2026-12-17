/**
 * fl-assets — Faultline asset pipeline CLI. Run: `node --experimental-strip-types src/cli.ts <cmd>`
 * (or the `fl-assets` bin / `pnpm --filter @faultline/asset-tools fl-assets <cmd>`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatReport, loadBudgets, runBudget } from "./budgets.ts";
import { buildManifest, emitHashed, serializeManifest } from "./manifest.ts";
import { optimizeFile, type TextureMode } from "./optimize.ts";
import { generatePlaceholders } from "./placeholders.ts";
import { ATLAS_KINDS, atlasPng } from "./textures.ts";

const HELP = `fl-assets <command> [options]

Commands:
  optimize <in.glb> --out <out.glb> [--textures auto|ktx2|none] [--no-meshopt]
      dedup, prune, weld, quantize, meshopt. KTX2 textures only when \`toktx\` is on PATH
      (auto: otherwise skipped with a warning).
  budget [--root assets] [--config <root>/budgets.json] [--json] [--verbose]
      Check every asset against budgets.json; prints a table, exits 1 on any violation (CI gate).
  manifest [--root assets] [--config ...] [--out <root>/manifest.json] [--emit <dir>] [--check]
      Content-hashed manifest with load packs (shell/menu/first-match/background).
      --emit copies files to <dir>/<name>.<hash>.<ext>; --check fails if the manifest is stale.
  atlas [--out <root>/placeholders/atlas] [--size 512]
      Per-faction gradient atlases (PNG, alpha = team mask) from @faultline/art-tokens.
  placeholders [--out <root>/placeholders] [--no-meshopt] [--contact-sheet]
      Regenerate the procedural placeholder kit (units, buildings, props, atlases, strata, VFX).
      --contact-sheet also renders preview/contact_sheet.png (24 px silhouettes, needs Playwright).
`;

/** Repo root = nearest ancestor of cwd holding pnpm-workspace.yaml (falls back to cwd). */
export function findRepoRoot(from = process.cwd()): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(from);
    dir = up;
  }
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.info(HELP);
    return cmd ? 0 : 1;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      root: { type: "string" },
      config: { type: "string" },
      out: { type: "string" },
      emit: { type: "string" },
      size: { type: "string" },
      textures: { type: "string" },
      "no-meshopt": { type: "boolean" },
      "contact-sheet": { type: "boolean" },
      json: { type: "boolean" },
      verbose: { type: "boolean" },
      check: { type: "boolean" },
    },
  });
  const root = resolve(values.root ?? join(findRepoRoot(), "assets"));
  const config = resolve(values.config ?? join(root, "budgets.json"));

  switch (cmd) {
    case "optimize": {
      const input = positionals[0];
      if (!input || !values.out) {
        console.error("usage: fl-assets optimize <in.glb> --out <out.glb>");
        return 2;
      }
      const tex = (values.textures ?? "auto") as TextureMode;
      if (!["auto", "ktx2", "none"].includes(tex)) {
        console.error(`--textures must be auto|ktx2|none, got ${tex}`);
        return 2;
      }
      mkdirSync(dirname(resolve(values.out)), { recursive: true });
      const r = await optimizeFile(resolve(input), resolve(values.out), {
        textures: tex,
        noMeshopt: values["no-meshopt"],
        log: (m) => console.info(m),
      });
      console.info(
        `${input} -> ${values.out}: ${(r.before / 1000).toFixed(1)} KB -> ${(r.after / 1000).toFixed(1)} KB (textures: ${r.textures})`,
      );
      return 0;
    }
    case "budget": {
      const report = await runBudget(root, loadBudgets(config));
      console.info(values.json ? JSON.stringify(report, null, 2) : formatReport(report, { verbose: values.verbose }));
      return report.ok ? 0 : 1;
    }
    case "manifest": {
      const m = buildManifest(root, loadBudgets(config));
      const text = serializeManifest(m);
      const out = resolve(values.out ?? join(root, "manifest.json"));
      if (values.check) {
        // Structural compare: formatting of the committed file does not matter.
        const cur = existsSync(out) ? readFileSync(out, "utf8") : "null";
        if (JSON.stringify(JSON.parse(cur)) !== JSON.stringify(m)) {
          console.error(`${out} is stale: run \`fl-assets manifest\``);
          return 1;
        }
        console.info(`${out} is up to date (buildHash ${m.buildHash})`);
        return 0;
      }
      writeFileSync(out, text);
      for (const [id, p] of Object.entries(m.packs)) {
        console.info(
          `${id.padEnd(12)} ${String(p.files.length).padStart(4)} files  ${(p.wireBytes / 1e6).toFixed(2)} MB wire`,
        );
      }
      console.info(`wrote ${out} (buildHash ${m.buildHash})`);
      if (values.emit) console.info(`emitted ${emitHashed(root, m, resolve(values.emit))} files to ${values.emit}`);
      return 0;
    }
    case "atlas": {
      const out = resolve(values.out ?? join(root, "placeholders", "atlas"));
      const size = Number(values.size ?? 512);
      mkdirSync(out, { recursive: true });
      for (const k of ATLAS_KINDS) {
        const file = join(out, `${k}_atlas.png`);
        writeFileSync(file, atlasPng(k, size));
        console.info(`wrote ${file}`);
      }
      return 0;
    }
    case "placeholders": {
      const out = resolve(values.out ?? join(root, "placeholders"));
      const r = await generatePlaceholders({ out, noMeshopt: values["no-meshopt"], log: (m) => console.info(m) });
      const bytes = r.models.reduce((n, m) => n + m.lods.reduce((k, l) => k + l.bytes, 0), 0);
      console.info(
        `placeholders: ${r.models.length} models, ${r.textures.length} textures, ${(bytes / 1e6).toFixed(2)} MB of glb -> ${out}`,
      );
      if (values["contact-sheet"]) {
        const { renderContactSheet } = await import("./contact-sheet.ts");
        const file = await renderContactSheet(out, r);
        console.info(file ? `wrote ${file}` : "contact sheet skipped (Playwright/Chromium unavailable)");
      }
      for (const p of r.problems) console.error(`  PROBLEM ${p}`);
      return r.problems.length ? 1 : 0;
    }
    default:
      console.error(`unknown command: ${cmd}\n\n${HELP}`);
      return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/cli.ts")) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : e);
      process.exitCode = 1;
    },
  );
}
