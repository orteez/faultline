/** What the reload and the drop measurement share: the servers, the browsers and the CPU accounting. */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { type BrowserType, chromium, firefox, webkit } from "@playwright/test";
import { RUN_DIR } from "../real-relay/env.ts";
import { backend, binaryPath, Service, serviceEnv } from "../real-relay/services.ts";

/**
 * Low-tier proxies: the whole browser process tree in a cgroup CPU quota, pinned to some logical CPUs. They bracket a
 * two-core low-end laptop whose cores are about a third as fast. `2core` gives it that total throughput but lets one
 * thread run faster; `1core` makes one thread that slow but leaves everything else to share it.
 */
export const PROFILES = {
  full: null,
  "2core": { cpus: "2,4", quota: "66%" },
  "1core": { cpus: "2", quota: "33%" },
} as const;
export type Profile = keyof typeof PROFILES;

export const CLIENT_PORT = 4291;
export const CLIENT_URL = `http://127.0.0.1:${CLIENT_PORT}`;
export const AT = backend("127.0.0.1:18891", "127.0.0.1:18890", join(RUN_DIR, "rejoin"));
export const root = resolve(import.meta.dirname, "../../..");
// Not under `test-results/`: every Playwright run in this package empties that.
export const outDir = resolve(import.meta.dirname, "results");
export const types: Record<string, BrowserType> = { chromium, firefox, webkit };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Linux reports CPU times in 1/100 s. */
const CLOCK_TICKS = 100;

/** CPU seconds used so far by this process and everything it started. */
function ownCpuSeconds(): Map<number, number> {
  const all = new Map<number, { parent: number; seconds: number }>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // The fields after the command, which may hold spaces: state, parent, …, utime (12th), stime (13th).
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      all.set(Number(entry), { parent: Number(f[1]), seconds: (Number(f[11]) + Number(f[12])) / CLOCK_TICKS });
    } catch {
      // The process has ended.
    }
  }
  const own = new Map<number, number>();
  for (const [pid, { seconds }] of all) {
    for (let p = pid; p > 1; p = all.get(p)?.parent ?? 0) {
      if (p !== process.pid) continue;
      own.set(pid, seconds);
      break;
    }
  }
  return own;
}

/** Busy CPU seconds of the whole machine, short-lived processes included. */
function machineCpuSeconds(): number {
  const [user, nice, system, , , irq, softirq] = readFileSync("/proc/stat", "utf8")
    .split("\n")[0]
    .split(/ +/)
    .slice(1)
    .map(Number);
  return (user + nice + system + irq + softirq) / CLOCK_TICKS;
}

/** Starts measuring; the returned function says how many CPUs processes other than ours have kept busy since. */
export function cpuMeter(): () => number {
  const before = { own: ownCpuSeconds(), all: machineCpuSeconds(), at: performance.now() };
  return () => {
    let used = 0;
    for (const [pid, seconds] of ownCpuSeconds()) used += seconds - (before.own.get(pid) ?? 0);
    const elapsed = (performance.now() - before.at) / 1000;
    return Math.max(0, (machineCpuSeconds() - before.all - used) / elapsed);
  };
}

/** CPUs kept busy by processes that are not ours, over the next few seconds. */
export async function outsideCpu(): Promise<number> {
  const read = cpuMeter();
  await sleep(3000);
  return read();
}

/** Chromium's headless default renders in software; ask it for the GPU. */
const launchArgs = (name: string) =>
  name === "chromium" ? { channel: "chromium", args: ["--use-angle=gl-egl", "--enable-gpu"] } : {};

export function launch(name: string, profile: Profile) {
  const limit = PROFILES[profile];
  if (!limit) return types[name].launch(launchArgs(name));
  const wrapper = join(RUN_DIR, `${name}-${profile}.sh`);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec systemd-run --user --scope -q -p CPUQuota=${limit.quota} -p CPUQuotaPeriodSec=10ms -- ` +
      // Chromium would otherwise move itself into a systemd scope of its own, out of the quota.
      `env DBUS_SESSION_BUS_ADDRESS=disabled: taskset -c ${limit.cpus} '${types[name].executablePath()}' "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return types[name].launch({ ...launchArgs(name), executablePath: wrapper });
}

/** A single-threaded integer loop, to say how much slower a limited browser really is. */
export async function calibrate(name: string, profile: Profile): Promise<number> {
  const browser = await launch(name, profile);
  const page = await browser.newPage();
  const ms = await page.evaluate(() => {
    const source = `onmessage = () => { const t = performance.now(); let h = 1;
      for (let i = 0; i < 3e8; i++) h = (Math.imul(h, 16777619) ^ i) | 0; postMessage([performance.now() - t, h]); }`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    return new Promise<number>((done) => {
      worker.onmessage = (e) => done(e.data[0]);
      worker.postMessage(0);
    });
  });
  await browser.close();
  return Math.round(ms);
}

export const machine = () =>
  `${cpus()[0].model}, ${cpus().length} logical CPUs, ${Math.round(totalmem() / 2 ** 30)} GiB, Linux ${release()}`;

export const commit = () => execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root }).toString().trim();

/** Builds and starts the real api and relay and serves a production client. */
export async function startStack(): Promise<{ stop: () => Promise<void> }> {
  mkdirSync(join(RUN_DIR, "rejoin"), { recursive: true });
  for (const name of ["api", "relay"] as const) {
    execFileSync("go", ["build", "-o", binaryPath(name), `./cmd/${name}`], {
      cwd: join(root, "server"),
      stdio: "inherit",
      env: serviceEnv(name, AT),
    });
  }
  const clientDir = join(root, "apps/client");
  const dist = join(RUN_DIR, "client");
  const env = { ...process.env, FAULTLINE_COI: "0" };
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dist, "--emptyOutDir"], { cwd: clientDir, env });

  const services: Service[] = [];
  const preview = spawn(
    "pnpm",
    ["exec", "vite", "preview", "--outDir", dist, "--port", String(CLIENT_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: clientDir, env, stdio: "ignore", detached: true },
  );
  const stop = async () => {
    await Promise.all(services.map((s) => s.kill()));
    if (preview.pid && preview.exitCode === null) process.kill(-preview.pid, "SIGKILL");
  };
  try {
    services.push(await Service.start("api", AT));
    services.push(await Service.start("relay", AT));
    return { stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
