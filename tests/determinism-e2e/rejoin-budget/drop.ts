// biome-ignore-all lint/suspicious/noConsole: a command-line tool
/**
 * Opt-in acceptance measurement of ADR-0036: how fast a page that stays open has control again after its socket
 * dropped. Never part of CI. See README.md in this directory.
 *
 * A browser holds slot 0 of a live bot match, through a proxy (`proxy.ts`). For each sample the proxy cuts its socket
 * and refuses new ones for a few seconds. Times run from the open of the socket that then succeeds until the sim has run
 * an order sent after it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CommandKind, MsgType, NO_UNIT, PlayerControlMode } from "@faultline/protocol";
import type { Browser, Page } from "@playwright/test";
import { BotMatch, createGuests, MAP_ID, type ResumeRecord } from "./bot-match.ts";
import {
  AT,
  CLIENT_URL,
  calibrate,
  commit,
  cpuMeter,
  launch,
  machine,
  outDir,
  outsideCpu,
  type Profile,
  sleep,
  startStack,
} from "./common.ts";
import { controlLimitMs, defaultDrops, openLimitMs } from "./limits.ts";
import { DropProxy } from "./proxy.ts";

const { values: args } = parseArgs({
  options: {
    browsers: { type: "string" },
    /** The match length, in turns, at which sampling starts. */
    turns: { type: "string" },
    /** Seconds for which new sockets are refused, comma separated, the same for every browser. */
    drops: { type: "string" },
    /** Samples per browser and drop length, judged against the limit. */
    samples: { type: "string" },
    /** Samples per browser and drop length under ADR-0034's proxy B, reported without a limit. */
    "proxy-samples": { type: "string" },
    "max-outside-cpu": { type: "string", default: "Infinity" },
    /** A few hundred turns, Chromium, one 3 s and one 12 s sample: checks the tool, measures nothing. */
    smoke: { type: "boolean", default: false },
    /** Check of the tool itself: hide the sim's position from the relay, so that the page rebuilds. */
    "force-rebuild": { type: "boolean", default: false },
  },
});

const smoke = args.smoke;
const BROWSERS = (args.browsers ?? (smoke ? "chromium" : "chromium,firefox,webkit")).split(",");
const TURNS = Number(args.turns ?? (smoke ? 400 : 30_000));
const given = args.drops ?? (smoke ? "3,12" : null);
const dropsFor = (browser: string) => (given === null ? defaultDrops(browser) : given.split(",").map(Number));
const SAMPLES = Number(args.samples ?? (smoke ? 1 : 8));
const PROXY_SAMPLES = Number(args["proxy-samples"] ?? (smoke ? 0 : 3));
const MAX_OUTSIDE = Number(args["max-outside-cpu"]);

const PROXY: Profile = "1core";
/** Where the page's relay socket goes. */
const DROP_PORT = 18892;
const TICK_MS = 50;
/** The relay ends a match at 72000 turns; no sample starts past this. */
const LAST_TURN = 68_000;
/** How long a browser may take to load the match and have control, and a sample to have it back. */
const LOAD_TIMEOUT_MS: Record<string, number> = { full: 180_000, "1core": 900_000 };
const CONTROL_TIMEOUT_MS: Record<string, number> = { full: 60_000, "1core": 600_000 };
/** Rough costs beyond the drop itself, for the expected duration and to start the proxy's match in time. */
const LOAD_ESTIMATE_S: Record<string, number> = { full: 10 + TURNS / 3000, "1core": 30 + TURNS / 300 };
const SAMPLE_ESTIMATE_S: Record<string, number> = { full: 8, "1core": 12 };

const phaseSeconds = (profile: Profile, samples: number) =>
  samples === 0
    ? 0
    : BROWSERS.reduce(
        (total, browser) =>
          total +
          LOAD_ESTIMATE_S[profile] +
          samples * dropsFor(browser).reduce((sum, d) => sum + d + SAMPLE_ESTIMATE_S[profile], 0),
        0,
      );

interface Cell {
  cx: number;
  cy: number;
  delta: number;
}

/** Which of the two kinds of relay path a socket used (ADR-0039 §1). */
type PathKind = "/ws" | "new";

/** What one relay socket of the page did. */
interface Link {
  path: PathKind;
  from: number;
  openAt: number | null;
  currentTurn: number | null;
  firstTurn: number | null;
  /** Turns from before `currentTurn`. */
  history: number;
  /** A turn arrived that did not follow the one before. */
  gap: boolean;
  next: number | null;
  /** How many turns the sim worker had been handed when this socket opened. */
  handedAtOpen: number;
}

interface Probe {
  /** The socket whose `resumeState` came last. */
  link: Link | null;
  /** The tick of the next turn the sim worker should be handed. */
  handed: number;
  workerGap: boolean;
  rebuilds: number;
  tookOver: boolean;
  order: Cell | null;
  levelAt: number | null;
  ranAt: number | null;
  ranTick: number | null;
  ranOk: boolean | null;
  /** SUBMIT frames that left the page since the sample was armed, and when the first did. */
  sent: number;
  sentAt: number | null;
  /** The path of the socket that had the last `welcome`, now and when the sample was armed. */
  welcomedOn: PathKind | null;
  previousPath: PathKind | null;
  /**
   * The checkpoints the page reported, by `HASH` or `caughtUp`: what asks for the slot back while the AI holds it
   * (ADR-0036 §2).
   */
  claims: { tick: number; at: number }[];
  /** The turn that gave the slot back from the AI, and when the sim worker was handed it. */
  handBack: { tick: number; at: number } | null;
  hashes: Map<number, number>;
  errors: string[];
  /** Starts a sample, before the drop. */
  arm: (n: number) => void;
}

/** Runs in the page before the client. Self-contained: it is serialized. */
function instrument({
  record,
  forceRebuild,
  kinds,
}: {
  record: ResumeRecord;
  forceRebuild: boolean;
  kinds: {
    terraform: number;
    control: number;
    ai: number;
    human: number;
    noUnit: number;
    turn: number;
    submit: number;
    hash: number;
  };
}): void {
  sessionStorage.setItem("faultline.activeMatch", JSON.stringify(record));
  type Hook = {
    sim: {
      cur: Int32Array;
      catchUp: { active: boolean };
      info: { width: number } | null;
      matchState: { hubs: { owner: number; x: number; y: number }[] } | null;
      send: (commands: object[]) => void;
    };
  };
  let lastTry = 0;
  let sample = 0;
  const probe: Probe = {
    link: null,
    handed: 0,
    workerGap: false,
    rebuilds: 0,
    tookOver: false,
    order: null,
    levelAt: null,
    ranAt: null,
    ranTick: null,
    ranOk: null,
    sent: 0,
    sentAt: null,
    welcomedOn: null,
    previousPath: null,
    claims: [],
    handBack: null,
    hashes: new Map(),
    errors: [],
    arm(n) {
      sample = n;
      probe.link = null;
      probe.rebuilds = 0;
      probe.tookOver = false;
      probe.order = null;
      probe.levelAt = probe.ranAt = probe.ranTick = probe.ranOk = null;
      probe.sent = 0;
      probe.sentAt = probe.handBack = null;
      probe.claims = [];
      probe.previousPath = probe.welcomedOn;
    },
  };
  (window as unknown as { __drop: Probe }).__drop = probe;

  /** Sends an order whenever the client would let the player give one, until the sim has run one. */
  setInterval(() => {
    const link = probe.link;
    const fl = (window as unknown as { __faultline?: Hook }).__faultline;
    if (probe.ranAt !== null || !link || link.currentTurn === null || !fl) return;
    const now = performance.now();
    if (probe.levelAt === null) {
      if (fl.sim.catchUp.active || (fl.sim.cur[0] ?? 0) < link.currentTurn) return;
      probe.levelAt = now;
    }
    if (now - lastTry < 50) return;
    const hub = fl.sim.matchState?.hubs.find((h) => h.owner === 0);
    if (!hub || !fl.sim.info) return;
    lastTry = now;
    // Cells are 2 m; step from the hub toward the middle of the map, and undo every other sample's change.
    const hx = Math.floor(hub.x / 2);
    const cell = {
      cx: hx + (hx < fl.sim.info.width / 2 ? 1 : -1) * (6 + (sample % 8)),
      cy: Math.floor(hub.y / 2),
      delta: sample % 2 === 0 ? 1 : -1,
    };
    probe.order = cell;
    // The client drops it, without a trace, while the player cannot command.
    fl.sim.send([{ kind: kinds.terraform, player: 0, unit: kinds.noUnit, radius: 1, ...cell }]);
  }, 5);

  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(url);
      if (forceRebuild) target.searchParams.delete("from");
      const link: Link = {
        path: /\/ws\/\d+$/.test(target.pathname) ? "new" : "/ws",
        from: Number(target.searchParams.get("from") ?? 0),
        openAt: null,
        currentTurn: null,
        firstTurn: null,
        history: 0,
        gap: false,
        next: null,
        handedAtOpen: 0,
      };
      super(target, protocols);
      this.addEventListener("open", () => {
        link.openAt = performance.now();
        link.handedAtOpen = probe.handed;
      });
      this.addEventListener("message", ({ data }) => {
        if (typeof data === "string") {
          const msg = JSON.parse(data) as { type: string; currentTurn: number };
          if (msg.type === "welcome") probe.welcomedOn = link.path;
          if (msg.type === "resumeState") {
            link.currentTurn = msg.currentTurn;
            probe.link = link;
          }
          return;
        }
        const view = new DataView(data as ArrayBuffer);
        if (view.getUint8(0) !== kinds.turn) return;
        const tick = view.getUint32(1, true);
        link.firstTurn ??= tick;
        if (link.next !== null && tick !== link.next) link.gap = true;
        link.next = tick + 1;
        if (link.currentTurn !== null && tick < link.currentTurn) link.history++;
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (data instanceof Uint8Array && data[0] === kinds.submit) {
        probe.sent++;
        probe.sentAt ??= performance.now();
      }
      if (data instanceof Uint8Array && data[0] === kinds.hash) {
        const tick = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
        probe.claims.push({ tick, at: performance.now() });
      }
      if (typeof data === "string") {
        const msg = JSON.parse(data) as { type?: string; tick: number };
        if (msg.type === "caughtUp") probe.claims.push({ tick: msg.tick, at: performance.now() });
      }
      super.send(data);
    }
  };

  type Turn = { tick: number; commands: { kind: number; slot?: number; mode?: number }[] };
  const handOver = ({ tick, commands }: Turn) => {
    if (tick !== probe.handed) probe.workerGap = true;
    probe.handed = tick + 1;
    for (const c of commands) {
      if (c.kind !== kinds.control || c.slot !== 0) continue;
      if (c.mode === kinds.ai) probe.tookOver = true;
      if (c.mode === kinds.human) probe.handBack ??= { tick, at: performance.now() };
    }
  };
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener("message", ({ data }) => {
        if (data.type === "error") probe.errors.push(String(data.message));
        if (data.type === "hash") probe.hashes.set(data.tick, data.hash >>> 0);
        // The sim's own account of the order: it says so also when it refuses the terraform, having run it.
        if (data.type !== "events" || probe.ranAt !== null || probe.sent === 0 || !probe.order) return;
        const { cx, cy, delta } = probe.order;
        for (const e of data.events) {
          if (e.type !== "terraform" || e.player !== 0 || e.cx !== cx || e.cy !== cy || e.delta !== delta) continue;
          probe.ranAt = performance.now();
          probe.ranTick = data.tick;
          probe.ranOk = e.ok;
        }
      });
    }
    override postMessage(message: unknown, transfer?: unknown): void {
      const msg = message as { type?: string; turns?: Turn[] } & Turn;
      if (msg.type === "turn") handOver(msg);
      if (msg.type === "turns") for (const t of msg.turns ?? []) handOver(t);
      if (msg.type === "restoreState") {
        probe.rebuilds++;
        probe.handed = 0;
      }
      super.postMessage(message, transfer as Transferable[]);
    }
  };
}

interface Sample {
  browser: string;
  profile: Profile;
  dropSeconds: number;
  /** Turns of the match when the socket was cut. */
  turns: number;
  /** `currentTurn` of the resume, the `from` the page asked for, and the history turns that arrived. */
  currentTurn: number | null;
  from: number | null;
  missedTurns: number | null;
  historyTurns: number | null;
  rebuilds: number | null;
  tookOver: boolean | null;
  /** The path kind of the socket that succeeded, and of the one that had the `welcome` before the drop. */
  path: PathKind | null;
  previousPath: PathKind | null;
  /** ms from the proxy listening again to the open of the socket that succeeded. */
  openAfterBlockMs: number | null;
  /** ms from that open until the sim was level, and until it had run an order: control. */
  levelMs: number | null;
  controlMs: number | null;
  /**
   * ms from the open to the checkpoints reported until the slot came back, to the turn that gave it back and to the
   * first order that left the page. No claim and no hand-back without a takeover.
   */
  claims: { tick: number; ms: number }[];
  handBackMs: number | null;
  handBackTick: number | null;
  firstOrderMs: number | null;
  ordersSent: number | null;
  /** Whether the sim accepted the terraform; either way it ran it. */
  orderAccepted: boolean | null;
  hashesChecked: number | null;
  load1: number;
  /** CPUs used by other processes just before the sample, and during it. */
  outsideCpuBefore: number;
  outsideCpu: number;
  /** Why the sample does not count as a kept sim with control; empty when it does. */
  failures: string[];
}

const round = (x: number) => Math.round(x * 100) / 100;

interface Session {
  browser: Browser;
  page: Page;
  errors: string[];
}

/** A browser that resumes slot 0 by a page load, waited for until it has control. */
async function openPage(name: string, profile: Profile, record: ResumeRecord): Promise<Session> {
  const browser = await launch(name, profile);
  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await context.addInitScript(instrument, {
      record,
      forceRebuild: args["force-rebuild"],
      kinds: {
        terraform: CommandKind.Terraform,
        control: CommandKind.PlayerControl,
        ai: PlayerControlMode.Ai,
        human: PlayerControlMode.Human,
        noUnit: NO_UNIT,
        turn: MsgType.Turn,
        submit: MsgType.Submit,
        hash: MsgType.Hash,
      },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // What a launched match's URL holds; `e2e` exposes the sim as `window.__faultline`.
    const query = new URLSearchParams({ match: record.matchId, relay: record.relayUrl, api: AT.apiUrl, map: MAP_ID });
    await page.goto(`${CLIENT_URL}/?e2e&${query}`);
    await page.waitForFunction(() => (window as unknown as { __drop: Probe }).__drop.ranAt !== null, undefined, {
      timeout: LOAD_TIMEOUT_MS[profile],
      polling: 250,
    });
    return { browser, page, errors };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

const storedRecord = async (page: Page) =>
  JSON.parse(await page.evaluate(() => sessionStorage.getItem("faultline.activeMatch") as string)) as ResumeRecord;

async function takeSample(
  match: BotMatch,
  session: Session,
  proxy: DropProxy,
  key: { browser: string; profile: Profile; dropSeconds: number },
  n: number,
): Promise<Sample> {
  const { page } = session;
  let before = await outsideCpu();
  while (before > MAX_OUTSIDE && match.tick < LAST_TURN && !match.error) before = await outsideCpu();
  if (match.error) throw match.error;
  if (match.tick >= LAST_TURN) throw new Error(`the match reached turn ${match.tick}: no room for more samples`);

  const result: Sample = {
    ...key,
    turns: match.tick,
    currentTurn: null,
    from: null,
    missedTurns: null,
    historyTurns: null,
    rebuilds: null,
    tookOver: null,
    path: null,
    previousPath: null,
    openAfterBlockMs: null,
    levelMs: null,
    controlMs: null,
    claims: [],
    handBackMs: null,
    handBackTick: null,
    firstOrderMs: null,
    ordersSent: null,
    orderAccepted: null,
    hashesChecked: null,
    load1: loadavg()[0],
    outsideCpuBefore: round(before),
    outsideCpu: 0,
    failures: [],
  };
  const meter = cpuMeter();
  const errorsBefore = session.errors.length;
  await page.evaluate((i) => (window as unknown as { __drop: Probe }).__drop.arm(i), n);
  const listeningAt = await proxy.drop(key.dropSeconds * 1000);

  const timeout = CONTROL_TIMEOUT_MS[key.profile];
  try {
    await page.waitForFunction(() => (window as unknown as { __drop: Probe }).__drop.ranAt !== null, undefined, {
      timeout,
      polling: 100,
    });
    // A checkpoint after control, to compare the sim that was kept with the bots'.
    await page.waitForFunction(
      () => {
        const d = (window as unknown as { __drop: Probe }).__drop;
        return [...d.hashes.keys()].some((tick) => tick > (d.ranTick as number));
      },
      undefined,
      { timeout: CONTROL_TIMEOUT_MS[key.profile], polling: 100 },
    );
  } catch (err) {
    result.failures.push(
      `no control within ${timeout / 1000} s of the drop's end: ${(err as Error).message.split("\n")[0]}`,
    );
  }
  const seen = await page.evaluate(() => {
    const d = (window as unknown as { __drop: Probe }).__drop;
    const { link, rebuilds, tookOver, levelAt, ranAt, ranOk, sent, workerGap, errors } = d;
    const { sentAt, previousPath, claims, handBack } = d;
    return {
      link,
      rebuilds,
      tookOver,
      levelAt,
      ranAt,
      ranOk,
      sent,
      sentAt,
      previousPath,
      claims,
      handBack,
      workerGap,
      errors,
      timeOrigin: performance.timeOrigin,
      hashes: [...d.hashes],
    };
  });
  result.outsideCpu = round(meter());

  const { link } = seen;
  result.rebuilds = seen.rebuilds;
  result.tookOver = seen.tookOver;
  result.ordersSent = seen.sent;
  result.orderAccepted = seen.ranOk;
  result.previousPath = seen.previousPath;
  result.handBackTick = seen.handBack?.tick ?? null;
  if (seen.rebuilds > 0) result.failures.push(`rebuilt (${seen.rebuilds} posted): not the kept-sim path`);
  if (link?.openAt != null && link.currentTurn !== null) {
    const { openAt } = link;
    const sinceOpen = (at: number) => Math.round(at - openAt);
    result.path = link.path;
    const { handBack } = seen;
    if (handBack) {
      result.handBackMs = sinceOpen(handBack.at);
      // From the open on: what was sent before the drop asked for nothing.
      result.claims = seen.claims
        .filter(({ at }) => at >= openAt && at <= handBack.at)
        .map(({ tick, at }) => ({ tick, ms: sinceOpen(at) }));
    }
    if (seen.sentAt !== null) result.firstOrderMs = sinceOpen(seen.sentAt);
    result.currentTurn = link.currentTurn;
    result.from = link.from;
    result.missedTurns = link.currentTurn - link.handedAtOpen;
    result.historyTurns = link.history;
    result.openAfterBlockMs = Math.round(seen.timeOrigin + link.openAt - listeningAt);
    if (seen.levelAt !== null) result.levelMs = Math.round(seen.levelAt - link.openAt);
    if (seen.ranAt !== null) result.controlMs = Math.round(seen.ranAt - link.openAt);
    if (link.from === 0 || link.from !== link.handedAtOpen) {
      result.failures.push(`asked from ${link.from}, the sim had been handed ${link.handedAtOpen} turns`);
    }
    if (link.history !== result.missedTurns || (link.history > 0 && link.firstTurn !== link.from) || link.gap) {
      result.failures.push(
        `expected the ${result.missedTurns} missed turns from ${link.handedAtOpen}, got ${link.history} from ${link.firstTurn}${link.gap ? " with a gap" : ""}`,
      );
    }
  } else {
    result.failures.push("no resume on a new socket");
  }
  if (seen.workerGap) result.failures.push("the sim worker was handed turns out of order");
  const errors = [...session.errors.slice(errorsBefore), ...seen.errors];
  if (errors.length > 0) result.failures.push(`page errors: ${errors}`);
  // The Node sim may be a moment behind the page.
  const newest = Math.max(0, ...seen.hashes.map(([tick]) => tick));
  while (match.tick < newest && !match.error) await sleep(50);
  const checked = seen.hashes.filter(([tick]) => match.hashes.has(tick));
  result.hashesChecked = checked.length;
  const wrong = checked.find(([tick, hash]) => match.hashes.get(tick) !== hash);
  if (wrong) result.failures.push(`wrong hash at tick ${wrong[0]}`);
  return result;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round((s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2);
};

/** What the sample took longer for than allowed. Proxy B has no limits. */
function overLimits(s: Sample): string[] {
  if (s.profile !== "full") return [];
  const over: string[] = [];
  const controlLimit = controlLimitMs(s.browser, s.dropSeconds);
  if (controlLimit !== undefined && s.controlMs !== null && s.controlMs > controlLimit) {
    over.push(`open → control ${s.controlMs} ms > ${controlLimit}`);
  }
  const openLimit = openLimitMs(s.browser, s.dropSeconds);
  if (openLimit !== undefined && s.openAfterBlockMs !== null && s.openAfterBlockMs > openLimit) {
    over.push(`block end → open ${s.openAfterBlockMs} ms > ${openLimit}`);
  }
  return over;
}

function summarize(samples: Sample[], wanted: Record<string, number>): boolean {
  console.log(
    "\n| Browser | CPU | Block | n | Open → control, ms (median / worst) | Open → level (median) | Block end → open (median / worst) | Its limit | AI took over | Turns | Result |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  let passed = true;
  for (const [profile, count] of Object.entries(wanted)) {
    for (const browser of BROWSERS) {
      for (const dropSeconds of dropsFor(browser)) {
        const s = samples.filter(
          (x) => x.browser === browser && x.profile === profile && x.dropSeconds === dropSeconds,
        );
        const good = s.filter((x) => x.failures.length === 0);
        const failed = s.length - good.length;
        const over = s.filter((x) => overLimits(x).length > 0).length;
        const openLimit = profile === "full" ? openLimitMs(browser, dropSeconds) : undefined;
        const ok = s.length === count && failed === 0 && over === 0;
        passed &&= ok;
        const ms = (values: (number | null)[]) => {
          const xs = values.filter((x): x is number => x !== null);
          return xs.length === 0 ? "-" : `${median(xs)} / ${Math.max(...xs)}`;
        };
        // Times of failed samples are not the kept path's, so they stay out of the figures.
        const level = ms(good.map((x) => x.levelMs)).split(" ")[0];
        const verdict = [
          failed > 0 ? `${failed} FAILED` : "",
          over > 0 ? `${over} OVER A LIMIT` : "",
          s.length < count ? `${count - s.length} NOT TAKEN` : "",
        ]
          .filter(Boolean)
          .join(", ");
        console.log(
          `| ${browser} | ${profile === "full" ? "full" : "proxy B (no limit)"} | ${dropSeconds} s | ${s.length} | ${ms(good.map((x) => x.controlMs))} ` +
            `| ${level} | ${ms(good.map((x) => x.openAfterBlockMs))} | ${openLimit ?? "none"} | ${s.filter((x) => x.tookOver).length}/${s.length} ` +
            `| ${s.length === 0 ? "-" : median(s.map((x) => x.turns))} | ${verdict || "ok"} |`,
        );
      }
    }
  }
  for (const [profile, browser] of Object.keys(wanted).flatMap((p) => BROWSERS.map((b) => [p, b]))) {
    const short = samples.filter((x) => x.browser === browser && x.profile === profile && x.dropSeconds === 3);
    if (short.length === 0) continue;
    const after = short.filter((x) => x.previousPath === "new").length;
    console.log(`${browser} ${profile}: ${after} of ${short.length} samples of 3 s followed a return on a new path`);
  }
  return passed;
}

async function main(): Promise<boolean> {
  const wanted: Record<string, number> = {};
  if (SAMPLES > 0) wanted.full = SAMPLES;
  if (PROXY_SAMPLES > 0) wanted[PROXY] = PROXY_SAMPLES;
  const lead = (TURNS * TICK_MS) / 1000;
  const expected = lead + 30 + Object.entries(wanted).reduce((sum, [p, n]) => sum + phaseSeconds(p as Profile, n), 0);
  const blocks = BROWSERS.map((b) => `${b} ${dropsFor(b).join(", ")} s`).join("; ");
  console.log(
    `drop measurement: ${BROWSERS.join(", ")}; ${TURNS} turns; block ${blocks}; ${SAMPLES} samples each, ` +
      `${PROXY_SAMPLES} under proxy B\nexpected duration: about ${Math.ceil(expected / 60)} min ` +
      "(longer on a busy machine with --max-outside-cpu)",
  );
  const acceptance =
    !args["force-rebuild"] &&
    TURNS >= 30_000 &&
    SAMPLES >= 8 &&
    PROXY_SAMPLES >= 1 &&
    ["chromium", "firefox", "webkit"].every((b) => BROWSERS.includes(b)) &&
    BROWSERS.every((b) => defaultDrops(b).every((d) => dropsFor(b).includes(d)));
  if (!acceptance) console.log("not an acceptance run: fewer turns, samples, browsers or drop lengths than ADR-0036");

  mkdirSync(outDir, { recursive: true });
  const stack = await startStack();
  const file = join(outDir, `drop-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const samples: Sample[] = [];
  const report: Record<string, unknown> = {};
  const save = () => writeFileSync(file, `${JSON.stringify({ ...report, samples }, null, 1)}\n`);
  const matches: BotMatch[] = [];
  let proxy: DropProxy | null = null;
  try {
    proxy = await DropProxy.start(Number(new URL(AT.relayUrl).port), DROP_PORT);
    const guests = await createGuests(AT.apiUrl);
    const calibration: Record<string, number> = {};
    for (const browser of BROWSERS) {
      for (const profile of Object.keys(wanted)) {
        calibration[`${browser}/${profile}`] = await calibrate(browser, profile as Profile);
      }
    }
    Object.assign(report, {
      acceptance,
      forceRebuild: args["force-rebuild"],
      machine: machine(),
      commit: commit(),
      map: MAP_ID,
      controlLimitsMs: Object.fromEntries(
        BROWSERS.map((b) => [b, Object.fromEntries(dropsFor(b).map((d) => [d, controlLimitMs(b, d) ?? null]))]),
      ),
      openLimitsMs: Object.fromEntries(
        BROWSERS.map((b) => [b, Object.fromEntries(dropsFor(b).map((d) => [d, openLimitMs(b, d) ?? null]))]),
      ),
      maxOutsideCpu: args["max-outside-cpu"],
      loadBefore: loadavg(),
      calibrationMs: calibration,
    });
    console.log(report);

    // A match per CPU profile, each started so that it reaches the turn count when the profile before it is done.
    let elapsed = 0;
    const phases = Object.entries(wanted).map(([profile, count]) => {
      const run = sleep(elapsed * 1000).then(() => BotMatch.start(AT.apiUrl, guests));
      run.catch(() => {});
      elapsed += phaseSeconds(profile as Profile, count);
      return { profile: profile as Profile, count, run };
    });

    for (const { profile, count, run } of phases) {
      const match = await run;
      matches.push(match);
      while (match.tick < TURNS && !match.error) await sleep(500);
      if (match.error) throw match.error;
      const released = match.releaseSlot0();
      // The page goes through the proxy; the bots keep their direct connections.
      const relayUrl = new URL(released.relayUrl);
      relayUrl.port = String(proxy.port);
      let record: ResumeRecord = { ...released, relayUrl: relayUrl.href };
      // One browser at a time: two pages would take CPU and GPU from each other, and only one can hold the slot.
      for (const browser of BROWSERS) {
        let session: Session | null = null;
        let n = 0;
        try {
          // Drop lengths take turns, so that whatever drifts over the run falls on all of them.
          for (let i = 0; i < count; i++) {
            for (const dropSeconds of dropsFor(browser)) {
              session ??= await openPage(browser, profile, record);
              const sample = await takeSample(match, session, proxy, { browser, profile, dropSeconds }, n++);
              samples.push(sample);
              console.log(JSON.stringify(sample));
              for (const over of overLimits(sample)) console.log(`FAIL: ${over}`);
              for (const failure of sample.failures) console.log(`FAIL: ${failure}`);
              save();
              record = await storedRecord(session.page);
              // A page that did not get control back may not be fit for another sample.
              if (sample.controlMs === null) {
                await session.browser.close();
                session = null;
              }
            }
          }
        } catch (err) {
          // The samples this leaves out fail the run; the other browsers still have theirs.
          console.log(`FAIL: ${browser} ${profile}: ${(err as Error).message}`);
          report.errors = [...((report.errors as string[]) ?? []), `${browser} ${profile}: ${(err as Error).message}`];
          if (session) record = await storedRecord(session.page).catch(() => record);
        } finally {
          await session?.browser.close();
        }
      }
      match.close();
    }
    const passed = summarize(samples, wanted);
    Object.assign(report, { passed, loadAfter: loadavg() });
    save();
    console.log(`\n${passed ? "PASS" : "FAIL"}${acceptance ? "" : " (not an acceptance run)"}\nwritten: ${file}`);
    return passed;
  } finally {
    for (const match of matches) match.close();
    await proxy?.close();
    await stack.stop();
  }
}

// Matches that were still waiting to start must not keep the process alive.
process.exit((await main()) ? 0 : 1);
