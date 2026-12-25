// biome-ignore-all lint/suspicious/noConsole: a command-line tool
/**
 * Opt-in measurement of ADR-0034's rejoin budgets; never part of CI. See README.md in this directory.
 *
 * It builds and starts the real api and relay and a production client, plays one bot match per group, and lets a
 * browser resume slot 0 of it after the AI took the slot over. Times run from the page's socket open.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BotMatch, createGuests, MAP_ID, type ResumeRecord } from "./bot-match.ts";
import {
  AT,
  CLIENT_URL,
  calibrate,
  commit,
  launch,
  machine,
  outDir,
  outsideCpu,
  PROFILES,
  type Profile,
  sleep,
  startStack,
} from "./common.ts";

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

const AWAY_MS = 12_000;
const TICK_MS = 50;
/** How long one sample is assumed to take, to stagger the matches so that each group samples at its turn count. */
const SAMPLE_ESTIMATE_MS: Record<Profile, number> = { full: 24_000, "2core": 45_000, "1core": 80_000 };

/** A sample taken further past its target is not the case being measured. */
const MAX_TURN_EXCESS = 0.1;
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

  mkdirSync(outDir, { recursive: true });
  const stack = await startStack();
  const matches: BotMatch[] = [];
  const samples: Sample[] = [];
  const renderers: Record<string, string> = {};
  const report: Record<string, unknown> = {};
  const file = join(outDir, `results-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const save = () => writeFileSync(file, `${JSON.stringify({ ...report, renderers, samples }, null, 1)}\n`);
  try {
    const guests = await createGuests(AT.apiUrl);

    const calibration: Record<string, number> = {};
    for (const browser of browsers) {
      for (const profile of new Set(groups.map((g) => g.profile))) {
        calibration[`${browser}/${profile}`] = await calibrate(browser, profile);
      }
    }
    Object.assign(report, {
      machine: machine(),
      commit: commit(),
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
    await stack.stop();
  }
}

await main();
// Matches that were still waiting to start must not keep the process alive after a failure.
process.exit(0);
