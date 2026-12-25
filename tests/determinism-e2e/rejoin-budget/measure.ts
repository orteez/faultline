// biome-ignore-all lint/suspicious/noConsole: a command-line tool
/**
 * Opt-in measurement of ADR-0034's rejoin budgets; never part of CI. See README.md in this directory.
 *
 * It builds and starts the real api and relay and a production client, plays one bot match per group, and lets a
 * browser resume slot 0 of it after the AI took the slot over. Times run from the page's socket open.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type BrowserType, chromium, firefox, webkit } from "@playwright/test";
import { RUN_DIR } from "../real-relay/env.ts";
import { backend, binaryPath, Service, serviceEnv } from "../real-relay/services.ts";
import { BotMatch, createGuests, MAP_ID, type ResumeRecord } from "./bot-match.ts";

const { values: args } = parseArgs({
  options: {
    browsers: { type: "string", default: "chromium,firefox,webkit" },
    /** `<turns>:<samples>:<cpu profile>[:norender]`, comma separated. `norender` draws no frames. */
    groups: { type: "string", default: "30000:5:full,14400:3:full,14400:3:2core,14400:3:1core" },
    /**
     * Each sample first waits until other processes use at most this many CPUs. Not the load average: our own samples
     * raise it, and the live match plays on during the wait.
     */
    "max-outside-cpu": { type: "string", default: "Infinity" },
  },
});

/**
 * Low-tier proxies: the whole browser process tree in a cgroup CPU quota, pinned to some logical CPUs. They bracket a
 * two-core low-end laptop whose cores are about a third as fast. `2core` gives it that total throughput but lets one
 * thread run faster; `1core` makes one thread that slow but leaves everything else to share it.
 */
const PROFILES = {
  full: null,
  "2core": { cpus: "2,4", quota: "66%" },
  "1core": { cpus: "2", quota: "33%" },
} as const;
type Profile = keyof typeof PROFILES;

const CLIENT_PORT = 4291;
const CLIENT_URL = `http://127.0.0.1:${CLIENT_PORT}`;
const AT = backend("127.0.0.1:18891", "127.0.0.1:18890", join(RUN_DIR, "rejoin"));
const AWAY_MS = 12_000;
const TICK_MS = 50;
/** How long one sample is assumed to take, to stagger the matches so that each group samples at its turn count. */
const SAMPLE_ESTIMATE_MS: Record<Profile, number> = { full: 24_000, "2core": 45_000, "1core": 80_000 };

const root = resolve(import.meta.dirname, "../../..");
// Not under `test-results/`: every Playwright run in this package empties that.
const outDir = resolve(import.meta.dirname, "results");
const types: Record<string, BrowserType> = { chromium, firefox, webkit };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A sample taken further past its target is not the case being measured. */
const MAX_TURN_EXCESS = 0.1;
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

/** CPUs kept busy by processes that are not ours, over the next few seconds. */
async function outsideCpu(): Promise<number> {
  const before = { own: ownCpuSeconds(), all: machineCpuSeconds(), at: performance.now() };
  await sleep(3000);
  const own = ownCpuSeconds();
  let used = 0;
  for (const [pid, seconds] of own) used += seconds - (before.own.get(pid) ?? 0);
  const elapsed = (performance.now() - before.at) / 1000;
  return Math.max(0, (machineCpuSeconds() - before.all - used) / elapsed);
}

/** Chromium's headless default renders in software; ask it for the GPU. */
const launchArgs = (name: string) =>
  name === "chromium" ? { channel: "chromium", args: ["--use-angle=gl-egl", "--enable-gpu"] } : {};

function launch(name: string, profile: Profile) {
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

/** Runs in the page before the client: seeds the session to resume and timestamps what the client does. */
function instrument({ record, noRender }: { record: ResumeRecord; noRender: boolean }): void {
  sessionStorage.setItem("faultline.activeMatch", JSON.stringify(record));
  const log = {
    marks: {} as Record<string, number>,
    currentTurn: 0,
    turnFrames: 0,
    frames: 0,
    longTaskMs: 0,
    aiAtCaughtUp: null as boolean | null,
    hashes: [] as [number, number][],
    errors: [] as string[],
  };
  (window as unknown as { __rejoin: typeof log }).__rejoin = log;
  const mark = (name: string) => {
    log.marks[name] ??= performance.now();
  };

  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener("open", () => mark("open"));
      this.addEventListener("message", ({ data }) => {
        if (typeof data === "string") {
          const msg = JSON.parse(data) as { type: string; currentTurn: number };
          if (msg.type === "welcome") mark("welcome");
          if (msg.type === "resumeState") log.currentTurn = msg.currentTurn;
          return;
        }
        // Byte 0 is the message type; 1 is TURN.
        if (new Uint8Array(data as ArrayBuffer)[0] !== 1) return;
        log.turnFrames++;
        if (log.currentTurn > 0 && log.turnFrames === log.currentTurn) mark("turnsDelivered");
      });
    }
  };

  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      let players: { slot: number; aiControlled: boolean }[] = [];
      this.addEventListener("message", ({ data }) => {
        if (data.type === "ready") mark("simReady");
        if (data.type === "error") log.errors.push(String(data.message));
        if (data.type === "hash") log.hashes.push([data.tick, data.hash >>> 0]);
        if (data.type === "matchState") {
          players = data.players;
          if (log.marks.caughtUp !== undefined && !players[0].aiControlled) mark("control");
        }
        if (data.type === "caughtUp") {
          mark("caughtUp");
          // The worker posts its match state just before this.
          log.aiAtCaughtUp = players[0]?.aiControlled ?? null;
          if (log.aiAtCaughtUp === false) mark("control");
        }
      });
    }
    override postMessage(message: unknown, transfer?: unknown): void {
      if ((message as { type?: string }).type === "restoreState") mark("rebuildStart");
      super.postMessage(message, transfer as Transferable[]);
    }
  };

  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = noRender
    ? () => 0
    : (callback) =>
        raf((t) => {
          if (log.marks.open !== undefined && log.marks.control === undefined) log.frames++;
          callback(t);
          // The first frame after `control` with nothing covering the world: what the player waits for.
          if (log.marks.control === undefined || log.marks.shown !== undefined) return;
          const cover = document.getElementById("catch-up-screen");
          if (document.getElementById("boot")?.hidden && (!cover || cover.style.display === "none")) {
            raf(() => mark("shown"));
          }
        });
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (log.marks.open !== undefined && log.marks.control === undefined) log.longTaskMs += e.duration;
      }
    }).observe({ entryTypes: ["longtask"] });
  }
}

/** A single-threaded integer loop, to say how much slower a limited browser really is. */
async function calibrate(name: string, profile: Profile): Promise<number> {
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

interface Sample {
  browser: string;
  profile: Profile;
  noRender: boolean;
  target: number;
  turns: number;
  units: number;
  entities: number;
  load1: number;
  /** CPUs used by other processes just before the sample. */
  outsideCpu: number;
  /** ms after socket open. */
  welcome: number;
  simReady: number;
  rebuildStart: number;
  turnsDelivered: number;
  caughtUp: number;
  control: number;
  /** The world is on screen. 0 with `norender`. */
  shown: number;
  /** Navigation start to socket open: page load, not part of the budget. */
  pageLoad: number;
  renderedFrames: number;
  longTaskMs: number;
  tookOver: boolean;
  hashesChecked: number;
}

async function sample(
  match: BotMatch,
  record: ResumeRecord,
  group: { browser: string; profile: Profile; noRender: boolean; target: number },
): Promise<{ result: Sample; record: ResumeRecord; renderer: string }> {
  await sleep(AWAY_MS);
  let outside = await outsideCpu();
  while (outside > Number(args["max-outside-cpu"]) && match.tick <= group.target * (1 + MAX_TURN_EXCESS)) {
    outside = await outsideCpu();
  }
  const browser = await launch(group.browser, group.profile);
  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await context.addInitScript(instrument, { record, noRender: group.noRender });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const turns = match.tick;
    const army = match.army();
    const load1 = loadavg()[0];
    // What a launched match's URL holds, and so what a reload has (`map` names the map to load ahead of `welcome`).
    const query = new URLSearchParams({ match: record.matchId, relay: record.relayUrl, api: AT.apiUrl, map: MAP_ID });
    await page.goto(`${CLIENT_URL}/?${query}`);
    await page.waitForFunction(
      () => (window as unknown as { __rejoin: { marks: { control?: number } } }).__rejoin.marks.control !== undefined,
      undefined,
      { timeout: 600_000, polling: 250 },
    );
    if (!group.noRender) {
      await page.waitForFunction(
        () => (window as unknown as { __rejoin: { marks: { shown?: number } } }).__rejoin.marks.shown !== undefined,
        undefined,
        { timeout: 30_000 },
      );
    }
    // Let a few checkpoints pass, to compare the rebuilt state with the bots' sim.
    await sleep(6000);
    const log = await page.evaluate(() => {
      const w = window as unknown as { __rejoin: Record<string, unknown> };
      const gl = document.createElement("canvas").getContext("webgl2");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      return {
        ...(w.__rejoin as {
          marks: Record<string, number>;
          currentTurn: number;
          frames: number;
          longTaskMs: number;
          aiAtCaughtUp: boolean | null;
          hashes: [number, number][];
          errors: string[];
        }),
        renderer: `${"gpu" in navigator ? "has WebGPU" : "no WebGPU"}; ${gl && ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "?"}`,
        next: sessionStorage.getItem("faultline.activeMatch"),
      };
    });
    if (errors.length > 0 || log.errors.length > 0) throw new Error(`page errors: ${[...errors, ...log.errors]}`);
    const checked = log.hashes.filter(([tick]) => match.hashes.has(tick));
    const wrong = checked.find(([tick, hash]) => match.hashes.get(tick) !== hash);
    if (wrong || checked.length === 0) throw new Error(`rebuilt state not verified (${wrong ?? "no checkpoint"})`);
    const open = log.marks.open;
    const at = (name: string) => Math.round(log.marks[name] - open);
    await context.close();
    return {
      renderer: log.renderer,
      record: JSON.parse(log.next as string) as ResumeRecord,
      result: {
        ...group,
        turns,
        ...army,
        load1,
        outsideCpu: Math.round(outside * 100) / 100,
        welcome: at("welcome"),
        simReady: at("simReady"),
        rebuildStart: at("rebuildStart"),
        turnsDelivered: at("turnsDelivered"),
        caughtUp: at("caughtUp"),
        control: at("control"),
        shown: group.noRender ? 0 : at("shown"),
        pageLoad: Math.round(open),
        renderedFrames: log.frames,
        longTaskMs: Math.round(log.longTaskMs),
        tookOver: log.aiAtCaughtUp === true,
        hashesChecked: checked.length,
      },
    };
  } finally {
    await browser.close();
  }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

async function main(): Promise<void> {
  const browsers = args.browsers.split(",");
  const groups = args.groups.split(",").flatMap((spec) => {
    const [target, samples, profile, render] = spec.split(":");
    if (!(profile in PROFILES)) throw new Error(`unknown cpu profile "${profile}"`);
    return browsers.map((browser) => ({
      browser,
      profile: profile as Profile,
      noRender: render === "norender",
      target: Number(target),
      samples: Number(samples),
    }));
  });

  mkdirSync(join(RUN_DIR, "rejoin"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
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
  const matches: BotMatch[] = [];
  const samples: Sample[] = [];
  const renderers: Record<string, string> = {};
  const report: Record<string, unknown> = {};
  const file = join(outDir, `results-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const save = () => writeFileSync(file, `${JSON.stringify({ ...report, renderers, samples }, null, 1)}\n`);
  try {
    services.push(await Service.start("api", AT));
    services.push(await Service.start("relay", AT));
    const guests = await createGuests(AT.apiUrl);

    const calibration: Record<string, number> = {};
    for (const browser of browsers) {
      for (const profile of new Set(groups.map((g) => g.profile))) {
        calibration[`${browser}/${profile}`] = await calibrate(browser, profile);
      }
    }
    Object.assign(report, {
      machine: `${cpus()[0].model}, ${cpus().length} logical CPUs, ${Math.round(totalmem() / 2 ** 30)} GiB, Linux ${release()}`,
      commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root }).toString().trim(),
      map: MAP_ID,
      loadBefore: loadavg(),
      calibrationMs: calibration,
    });
    console.log(report);

    // Each group gets a match of its own, started so that it reaches its turn count when the groups before it are done.
    let elapsed = 0;
    const schedule = groups.map((group) => {
      const offset = elapsed;
      elapsed += group.samples * SAMPLE_ESTIMATE_MS[group.profile];
      return { group, offset, runFor: group.target * TICK_MS };
    });
    const lead = Math.max(...schedule.map((g) => g.runFor - g.offset));
    const planned = schedule.map(({ group, offset, runFor }) => {
      const run = sleep(lead + offset - runFor).then(() => BotMatch.start(AT.apiUrl, guests));
      run.catch(() => {});
      return { group, run };
    });
    const bare: Record<string, number> = {};
    for (const { group, run } of planned) {
      const match = await run;
      matches.push(match);
      while (match.tick < group.target && !match.error) await sleep(1000);
      if (match.error) throw match.error;
      let record = match.releaseSlot0();
      const { samples: count, ...key } = group;
      for (let i = 0; i < count; i++) {
        const taken = await sample(match, record, key);
        record = taken.record;
        const { turns } = taken.result;
        if (turns > key.target * (1 + MAX_TURN_EXCESS)) {
          // Later samples of this match would only be longer.
          console.log(`discarded ${key.browser} ${key.profile} ${key.target}: ${turns} turns; ${count - i} not taken`);
          break;
        }
        renderers[group.browser] = taken.renderer;
        samples.push(taken.result);
        console.log(JSON.stringify(taken.result));
        save();
      }
      bare[group.target] ??= Math.round(match.bareRebuildMs(group.target));
      report.bareRebuildMsNode = bare;
      match.close();
    }
    report.loadAfter = loadavg();
    save();

    console.log(
      "\n| Turns | CPU | Browser | n | Socket open → control, ms (min / median / max) | World shown (median) | Turns delivered (median) | Units / entities | Turns sampled (median) |",
    );
    console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const { samples: _, ...g } of groups) {
      const s = samples.filter(
        (x) => x.browser === g.browser && x.profile === g.profile && x.noRender === g.noRender && x.target === g.target,
      );
      if (s.length === 0) continue;
      const control = s.map((x) => x.control);
      console.log(
        `| ${g.target} | ${g.profile}${g.noRender ? ", no render" : ""} | ${g.browser} | ${s.length} | ${Math.min(...control)} / ${median(control)} / ${Math.max(...control)} ` +
          `| ${median(s.map((x) => x.shown))} | ${median(s.map((x) => x.turnsDelivered))} | ${median(s.map((x) => x.units))} / ${median(s.map((x) => x.entities))} | ${median(s.map((x) => x.turns))} |`,
      );
    }
    console.log("bare rebuild in Node, ms:", bare, "\nwritten:", file);
  } finally {
    for (const match of matches) match.close();
    await Promise.all(services.map((s) => s.kill()));
    if (preview.pid) process.kill(-preview.pid, "SIGKILL");
  }
}

await main();
// Matches that were still waiting to start must not keep the process alive after a failure.
process.exit(0);
