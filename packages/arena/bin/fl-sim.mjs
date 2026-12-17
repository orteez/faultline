#!/usr/bin/env node
// `fl-sim` — Faultline headless arena CLI. Thin shim: runs src/cli.ts with Node's built-in
// TypeScript type stripping (Node >= 22.18 has it on by default; older 22.x need the flag).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

if (process.features?.typescript) {
  process.removeAllListeners("warning");
  process.on("warning", (w) => {
    if (w.name !== "ExperimentalWarning") console.warn(w);
  });
  const { cli } = await import(entry);
  process.exitCode = await cli(process.argv.slice(2));
} else {
  const r = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  process.exitCode = r.status ?? 1;
}
