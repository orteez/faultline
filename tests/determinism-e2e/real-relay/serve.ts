/** Builds and runs `cmd/api` or `cmd/relay` for Playwright's `webServer`. */
import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";
import { binaryPath, SHARED, serviceEnv } from "./services.ts";

const name = process.argv[2];
if (name !== "api" && name !== "relay") throw new Error("usage: serve.ts api|relay");

const serverDir = resolve(import.meta.dirname, "../../../server");
const binary = binaryPath(name);
execFileSync("go", ["build", "-o", binary, `./cmd/${name}`], { cwd: serverDir, stdio: "inherit" });

const child = spawn(binary, { env: serviceEnv(name, SHARED), stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill("SIGKILL"));
child.on("exit", (code) => process.exit(code ?? 1));
