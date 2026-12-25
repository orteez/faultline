/**
 * How `cmd/api` and `cmd/relay` are configured, for Playwright's `webServer` (serve.ts) and for tests that need a pair
 * of their own to stop and restart. Fails closed: no dev-insecure mode.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  API_ADDR,
  OWN_API_ADDR,
  OWN_RELAY_ADDR,
  RELAY_ADDR,
  RUN_DIR,
  SERVICE_TOKEN,
  TICKET_PUBLIC_KEY,
  TICKET_SEED,
  TOKEN_SECRET,
} from "./env.ts";

export type ServiceName = "api" | "relay";

/** Where one api and relay pair listens and keeps its files. */
export interface Backend {
  apiAddr: string;
  apiUrl: string;
  apiDataDir: string;
  relayAddr: string;
  relayUrl: string;
  spoolDir: string;
}

export function backend(apiAddr: string, relayAddr: string, dir: string): Backend {
  return {
    apiAddr,
    apiUrl: `http://${apiAddr}`,
    apiDataDir: join(dir, "api-data"),
    relayAddr,
    relayUrl: `http://${relayAddr}`,
    spoolDir: join(dir, "spool"),
  };
}

/** The pair Playwright's `webServer` starts, which most specs share. */
export const SHARED = backend(API_ADDR, RELAY_ADDR, RUN_DIR);

/** `go build` output of serve.ts, which has run for both services before any test starts. */
export const binaryPath = (name: ServiceName) => join(RUN_DIR, name);

export function serviceEnv(name: ServiceName, at: Backend): NodeJS.ProcessEnv {
  // Only what the service needs: no FAULTLINE_DEV_INSECURE or RELAY_* left over from the caller's shell.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(FAULTLINE_|RELAY_|API_)/.test(key)),
  );
  return Object.assign(
    env,
    { FAULTLINE_SERVICE_TOKEN: SERVICE_TOKEN, LOG_FORMAT: "text" },
    name === "api"
      ? {
          API_ADDR: at.apiAddr,
          API_TOKEN_SECRET: TOKEN_SECRET,
          API_TICKET_PRIVATE_KEY: TICKET_SEED,
          API_DATA_DIR: at.apiDataDir,
          RELAY_PUBLIC_URL: `ws://${at.relayAddr}/ws`,
        }
      : {
          RELAY_ADDR: at.relayAddr,
          RELAY_TICKET_PUBLIC_KEYS: TICKET_PUBLIC_KEY,
          RELAY_API_URL: at.apiUrl,
          RELAY_SPOOL_DIR: at.spoolDir,
        },
  );
}

/** A service process a test controls. Signals go to the binary itself. */
export class Service {
  /** Everything the process has written. */
  output = "";
  /** The exit code, or the signal that killed it. */
  readonly exited: Promise<number | NodeJS.Signals>;
  private readonly child: ChildProcess;

  private constructor(name: ServiceName, at: Backend) {
    this.child = spawn(binaryPath(name), { env: serviceEnv(name, at), stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [this.child.stdout, this.child.stderr]) {
      stream?.on("data", (chunk) => {
        this.output += chunk;
      });
    }
    this.exited = new Promise((resolve, reject) => {
      this.child.on("error", reject);
      this.child.on("exit", (code, signal) => resolve(code ?? (signal as NodeJS.Signals)));
    });
  }

  signal(signal: NodeJS.Signals): void {
    this.child.kill(signal);
  }

  async kill(): Promise<void> {
    this.signal("SIGKILL");
    await this.exited;
  }

  static async start(name: ServiceName, at: Backend): Promise<Service> {
    const service = new Service(name, at);
    const url = `${name === "api" ? at.apiUrl : at.relayUrl}/healthz`;
    try {
      await expect
        .poll(
          () =>
            fetch(url).then(
              (r) => r.ok,
              () => false,
            ),
          { message: `own ${name} is up` },
        )
        .toBe(true);
    } catch (err) {
      await service.kill();
      throw new Error(`${name} did not start:\n${service.output}`, { cause: err });
    }
    return service;
  }
}

/** An api and relay of one test's own, so that it can stop them without disturbing the other specs. */
export class OwnStack {
  readonly at = backend(OWN_API_ADDR, OWN_RELAY_ADDR, mkdtempSync(join(RUN_DIR, "own-")));
  private readonly started: Service[] = [];

  async start(name: ServiceName): Promise<Service> {
    const service = await Service.start(name, this.at);
    this.started.push(service);
    return service;
  }

  /** Kills whatever still runs; for `afterEach`, which also runs after a timeout. */
  async stop(): Promise<void> {
    await Promise.all(this.started.splice(0).map((s) => s.kill()));
  }
}
