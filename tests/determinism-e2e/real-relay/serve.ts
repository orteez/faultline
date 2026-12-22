/** Builds and runs `cmd/api` or `cmd/relay` for Playwright's `webServer`, failing closed: no dev-insecure mode. */
import { execFileSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import {
  API_ADDR,
  API_DATA_DIR,
  API_URL,
  RELAY_ADDR,
  RELAY_WS_URL,
  RUN_DIR,
  SERVICE_TOKEN,
  TICKET_PUBLIC_KEY,
  TICKET_SEED,
  TOKEN_SECRET,
} from "./env.ts";

const name = process.argv[2];
if (name !== "api" && name !== "relay") throw new Error("usage: serve.ts api|relay");

const serverDir = resolve(import.meta.dirname, "../../../server");
const binary = join(RUN_DIR, name);
execFileSync("go", ["build", "-o", binary, `./cmd/${name}`], { cwd: serverDir, stdio: "inherit" });

// Only what the service needs: no FAULTLINE_DEV_INSECURE or RELAY_* left over from the caller's shell.
const env: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(FAULTLINE_|RELAY_|API_)/.test(key)),
);
Object.assign(
  env,
  { FAULTLINE_SERVICE_TOKEN: SERVICE_TOKEN, LOG_FORMAT: "text" },
  name === "api"
    ? {
        API_ADDR,
        API_TOKEN_SECRET: TOKEN_SECRET,
        API_TICKET_PRIVATE_KEY: TICKET_SEED,
        API_DATA_DIR,
        RELAY_PUBLIC_URL: RELAY_WS_URL,
      }
    : {
        RELAY_ADDR,
        RELAY_TICKET_PUBLIC_KEYS: TICKET_PUBLIC_KEY,
        RELAY_API_URL: API_URL,
        RELAY_SPOOL_DIR: join(RUN_DIR, "spool"),
      },
);

const child = spawn(binary, { env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill("SIGKILL"));
child.on("exit", (code) => process.exit(code ?? 1));
