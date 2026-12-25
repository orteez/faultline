/**
 * Runs the real-relay suite in several Playwright runs at once, for local use. Each has its own api, relay and client:
 * specs compare server-wide counters such as `desyncs_total`, so they cannot share a server. Arguments go to Playwright.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const groups = Number(process.env.E2E_GROUPS ?? 3);
if (!Number.isInteger(groups) || groups < 1 || groups > 9) throw new Error("E2E_GROUPS must be 1 to 9");

const run = (group: number): Promise<number> =>
  new Promise((done) => {
    const child = spawn(
      "pnpm",
      [
        ...["exec", "playwright", "test", "-c", "playwright.relay.config.ts", "--fully-parallel"],
        // Playwright empties its output folder, so the groups may not share one.
        ...[`--shard=${group}/${groups}`, `--output=test-results/real-relay-${group}`],
        ...process.argv.slice(2),
      ],
      {
        cwd: resolve(import.meta.dirname, ".."),
        env: { ...process.env, E2E_STACK: String(group - 1) },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => console.log(`[${group}] ${line}`));
    }
    child.on("error", (err) => {
      console.error(`[${group}] ${err.message}`);
      done(1);
    });
    child.on("close", (code) => done(code ?? 1));
  });

const codes = await Promise.all(Array.from({ length: groups }, (_, i) => run(i + 1)));
const failed = codes.flatMap((code, i) => (code === 0 ? [] : [i + 1]));
console.log(failed.length === 0 ? `All ${groups} groups passed.` : `Failed groups: ${failed.join(", ")}`);
process.exitCode = failed.length === 0 ? 0 : 1;
