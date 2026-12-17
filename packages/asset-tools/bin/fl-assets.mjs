#!/usr/bin/env node
// fl-assets launcher: the CLI is TypeScript run directly by Node's type stripping
// (built in on Node >= 22.18; older Node 22 re-execs with --experimental-strip-types).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
if (process.features.typescript) {
  const { main } = await import(cli);
  process.exitCode = await main(process.argv.slice(2));
} else {
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", cli, ...process.argv.slice(2)],
    {
      stdio: "inherit",
    },
  );
  process.exitCode = r.status ?? 1;
}
