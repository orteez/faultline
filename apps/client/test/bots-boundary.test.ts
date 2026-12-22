/**
 * ADR-0032 §2: `@faultline/arena/bots` is the only arena entry point apps may import, and it loads without any
 * `node:` module, so arena's CLI, worker threads and statistics stay out of the client bundle.
 */
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../../..");
const builtins = new Set(builtinModules);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : sources(join(dir, e.name));
    return /\.(ts|tsx|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : [];
  });
}

describe("bot bundle boundary", () => {
  it("bundles @faultline/arena/bots for the browser without any node module", async () => {
    const nodeImports: string[] = [];
    const bundled: string[] = [];
    await build({
      configFile: false,
      logLevel: "silent",
      root: resolve(repo, "apps/client"),
      plugins: [
        {
          name: "no-node-imports",
          enforce: "pre",
          resolveId(source: string, importer: string | undefined) {
            if (source.startsWith("node:") || builtins.has(source.split("/")[0])) {
              nodeImports.push(`${source} <- ${importer}`);
              return { id: source, external: true };
            }
            return null;
          },
          moduleParsed(info: { id: string }) {
            bundled.push(info.id);
          },
        },
      ],
      build: {
        write: false,
        minify: false,
        lib: { entry: resolve(repo, "packages/arena/src/bots/browser.ts"), formats: ["es"] },
      },
    });
    expect(nodeImports).toEqual([]);
    expect(bundled.some((id) => id.endsWith("arena/src/view.ts"))).toBe(true);
    expect(
      bundled.filter((id) => /arena\/src\/(cli|batch|worker|sweep|compare|aggregate|index)\.ts$/.test(id)),
    ).toEqual([]);
  }, 60_000);

  it("apps import no other arena entry point", () => {
    const offenders: string[] = [];
    for (const app of readdirSync(join(repo, "apps"))) {
      for (const file of sources(join(repo, "apps", app, "src"))) {
        const code = readFileSync(file, "utf8");
        for (const [, spec] of code.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']*arena[^"']*)["']/g)) {
          if (spec !== "@faultline/arena/bots") offenders.push(`${file}: ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
