/** Drives the client's real lobby UI and reads match state through its `?e2e` hook. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Command,
  CommandKind,
  decodeMessage,
  type MatchDescriptor,
  MsgType,
  NO_UNIT,
  PlayerControlMode,
} from "@faultline/protocol";
import { type Browser, type BrowserContext, expect, type Page } from "@playwright/test";
import { CLIENT_URL } from "./env.ts";
import { type Backend, SHARED } from "./services.ts";

export interface ClientHook {
  sim: {
    cur: Int32Array;
    heights: Uint8Array;
    hashes: Map<number, number>;
    matchState: {
      tick: number;
      outcome: { winnerTeam: number; reason: string; tick: number } | null;
      players: { slot: number; leader: string; aiControlled: boolean }[];
      hubs: { id: number; owner: number; x: number; y: number }[];
      activeDisaster: { disasterId: string } | null;
    } | null;
    send: (commands: Command[]) => void;
    captureState: () => Promise<{ snapshot: Uint8Array }>;
    info: { width: number; height: number } | null;
  };
  matchHud: { opts: { localPlayer: number } };
  terrain: { dirty: { pending: number } };
  units: { drawCalls: number };
}

/** Wide enough for the whole top bar. */
const VIEWPORT = { width: 1280, height: 600 };

/**
 * Draws at most 10 frames a second. CI and headless Chromium render in software, and four clients at full rate starve
 * each other's sockets and sim workers. The sim runs in a worker and is not affected.
 */
function throttleRendering(): void {
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => window.setTimeout(() => raf(callback), 100);
  const cancel = window.cancelAnimationFrame.bind(window);
  window.cancelAnimationFrame = (handle) => {
    window.clearTimeout(handle);
    cancel(handle);
  };
}

/** One relay socket of a page: what it asked for and what came back. */
export interface Link {
  /** The `from` of its URL, 0 when it had none. */
  from: number;
  /** `currentTurn` of its `resumeState`. */
  currentTurn: number | null;
  firstTurn: number | null;
  /** Turns from before `currentTurn`. */
  history: number;
}

export type Disasters = "off" | "light" | "chaos";
export const HASH_INTERVAL = 50;
export const TICK_MS = 50;

export class Client {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly label: string;
  /** Uncaught exceptions; every test expects none. */
  readonly errors: string[] = [];
  /** `resumeState` control frames received, newest last. */
  readonly resumeStates: { tick: number; data: string | null }[] = [];
  /** `botHost` / `botHostEnd` control frames received, newest last. */
  readonly botHosts: { type: string; slot: number }[] = [];
  /** Player commands in the turns received: the turn and the slot they act for. */
  readonly commands: { tick: number; player: number }[] = [];
  /** Every relay socket the page opened, newest last. */
  readonly links: Link[] = [];
  /** TURN frames received. */
  turnFrames = 0;
  /** Slot handovers in the turns received, newest last. */
  readonly controls: { slot: number; ai: boolean }[] = [];

  private constructor(label: string, context: BrowserContext, page: Page) {
    this.label = label;
    this.context = context;
    this.page = page;
    page.on("pageerror", (err) => this.errors.push(`[${label}] ${err.message}`));
    page.on("websocket", (ws) => {
      const from = Number(new URL(ws.url()).searchParams.get("from") ?? 0);
      const link: Link = { from, currentTurn: null, firstTurn: null, history: 0 };
      this.links.push(link);
      ws.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") {
          const frame = decodeMessage(new Uint8Array(payload));
          if (frame.type !== MsgType.Turn) return;
          this.turnFrames++;
          link.firstTurn ??= frame.tick;
          if (link.currentTurn !== null && frame.tick < link.currentTurn) link.history++;
          for (const cmd of frame.commands) {
            if (cmd.kind !== CommandKind.PlayerControl) {
              this.commands.push({ tick: frame.tick, player: cmd.player });
              continue;
            }
            this.controls.push({ slot: cmd.slot, ai: cmd.mode === PlayerControlMode.Ai });
          }
          return;
        }
        const msg = JSON.parse(payload) as {
          type: string;
          tick: number;
          data: string | null;
          slot: number;
          currentTurn: number;
        };
        if (msg.type === "botHost" || msg.type === "botHostEnd") this.botHosts.push(msg);
        if (msg.type === "resumeState") {
          this.resumeStates.push(msg);
          link.currentTurn = msg.currentTurn;
        }
      });
    });
  }

  /** A fresh browser context (its own guest account) on a local game with the multiplayer panel open. */
  static async open(
    browser: Browser,
    label: string,
    opts: { leader?: string; disasters?: Disasters; initScript?: () => void; backend?: Backend; invite?: string } = {},
  ): Promise<Client> {
    const context = await browser.newContext({ viewport: VIEWPORT });
    await context.addInitScript(throttleRendering);
    if (opts.initScript) await context.addInitScript(opts.initScript);
    const client = new Client(label, context, await context.newPage());
    const query = new URLSearchParams({
      ai: "none",
      api: (opts.backend ?? SHARED).apiUrl,
      leader: opts.leader ?? "terra",
      disasters: opts.disasters ?? "off",
      ...(opts.invite === undefined ? {} : { join: opts.invite }),
    });
    await client.page.goto(`${CLIENT_URL}/?webgl&e2e&${query}`);
    await client.waitForHook();
    // An invite link opens the panel itself, and the button would close it again.
    if (opts.invite === undefined) await client.page.locator("#hud-online-btn").click();
    await expect(client.modal).toBeVisible();
    return client;
  }

  get modal() {
    return this.page.locator("#multiplayer-modal");
  }

  async waitForHook(): Promise<void> {
    await this.page.waitForFunction(
      () => Boolean((window as unknown as { __faultline?: ClientHook }).__faultline?.sim.matchState),
      undefined,
      { timeout: 90_000 },
    );
  }

  /** Waits for the page to have left the lobby for the match and simulated `tick` ticks of it. */
  async waitForMatchTick(tick: number, timeout = 90_000 + tick * TICK_MS): Promise<void> {
    await this.page.waitForURL(/[?&]match=/, { timeout: 60_000 });
    await this.page.waitForFunction(
      (t) => ((window as unknown as { __faultline?: ClientHook }).__faultline?.sim.matchState?.tick ?? -1) >= t,
      tick,
      { timeout },
    );
  }

  tick(): Promise<number> {
    return this.page.evaluate(() => (window as unknown as { __faultline: ClientHook }).__faultline.sim.cur[0]);
  }

  state() {
    return this.page.evaluate(() => (window as unknown as { __faultline: ClientHook }).__faultline.sim.matchState);
  }

  slot(): Promise<number> {
    return this.page.evaluate(
      () => (window as unknown as { __faultline: ClientHook }).__faultline.matchHud.opts.localPlayer,
    );
  }

  send(commands: Command[]): Promise<void> {
    return this.page.evaluate(
      (cmds) => (window as unknown as { __faultline: ClientHook }).__faultline.sim.send(cmds),
      commands,
    );
  }

  /** Checkpoint hashes `[tick, hash]` for every checkpoint in `[from, to]`, once the page has all of them. */
  async hashes(from: number, to: number): Promise<[number, number][]> {
    const first = Math.ceil(from / HASH_INTERVAL) * HASH_INTERVAL;
    const ticks: number[] = [];
    for (let t = first; t <= to; t += HASH_INTERVAL) ticks.push(t);
    const handle = await this.page.waitForFunction(
      (wanted) => {
        const hashes = (window as unknown as { __faultline?: ClientHook }).__faultline?.sim.hashes;
        if (!hashes || !wanted.every((t) => hashes.has(t))) return null;
        return wanted.map((t) => [t, hashes.get(t) as number]);
      },
      ticks,
      { timeout: 90_000 + to * TICK_MS },
    );
    return (await handle.jsonValue()) as [number, number][];
  }

  /**
   * Terraforms next to this player's hub and returns the cell, so that another client can confirm that the command
   * went through the relay.
   */
  async terraformByHub(offset: number): Promise<number> {
    const cell = await this.page.evaluate((dx) => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      const player = fl.matchHud.opts.localPlayer;
      const hub = fl.sim.matchState?.hubs.find((h) => h.owner === player);
      if (!hub || !fl.sim.info) throw new Error("no hub");
      const { width, height } = fl.sim.info;
      // Cells are 2 m; step from the hub toward the middle of the map.
      const hx = Math.floor(hub.x / 2);
      const hy = Math.floor(hub.y / 2);
      const cx = hx + (hx < width / 2 ? dx : -dx);
      return { player, cx, cy: hy, index: hy * width + cx, height: fl.sim.heights[hy * width + cx], h: height };
    }, offset);
    await this.send([
      {
        kind: CommandKind.Terraform,
        player: cell.player,
        unit: NO_UNIT,
        cx: cell.cx,
        cy: cell.cy,
        radius: 1,
        delta: 1,
      },
    ]);
    await this.waitForHeight(cell.index, cell.height + 1);
    return cell.index;
  }

  heightAt(index: number): Promise<number> {
    return this.page.evaluate(
      (i) => (window as unknown as { __faultline: ClientHook }).__faultline.sim.heights[i],
      index,
    );
  }

  async waitForHeight(index: number, height: number): Promise<void> {
    await expect.poll(() => this.heightAt(index), { message: `${this.label}: terraform` }).toBe(height);
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

export interface Lobby {
  matchId: string;
  descriptor: MatchDescriptor;
}

/**
 * Create, join by code, pick a leader, ready and launch, all through the multiplayer panel. `clients[0]` hosts and
 * slots follow join order. Each entry of `leaders` is picked in the lobby. In coop, the host then fills the slots
 * after the last client with `bots`.
 */
export async function launchLobby(
  clients: Client[],
  mode: "1v1" | "2v2" | "coop",
  leaders: string[],
  bots: string[] = [],
): Promise<Lobby> {
  const [host, ...guests] = clients;
  // The host navigates to the match as soon as it has this reply, so read it on the way through.
  let reply: { matchId: string; descriptor: MatchDescriptor } | null = null;
  await host.page.route("**/v1/matches/*/launch", async (route) => {
    const response = await route.fetch();
    if (route.request().method() === "POST") reply = await response.json();
    await route.fulfill({ response });
  });
  await host.modal.locator(`button[data-mode="${mode}"]`).click();
  await host.modal.getByRole("button", { name: "Create Private Match" }).click();
  const code = host.modal.locator("code");
  await expect(code).toHaveText(/^[A-Z0-9]{6}$/);
  const joinCode = (await code.textContent()) as string;

  for (const [i, guest] of guests.entries()) {
    await guest.modal.getByPlaceholder("Enter join code").fill(joinCode);
    await guest.modal.getByRole("button", { name: "Join", exact: true }).click();
    await expect(guest.modal.getByText(`${i + 2} · Team`)).toContainText("(you)");
  }
  for (const [i, client] of clients.entries()) {
    await client.modal.getByLabel("Leader").selectOption(leaders[i]);
  }
  // Below the join code, which is above the slots: the panel itself may scroll to reach a slot's controls.
  const readyTops = () =>
    Promise.all(
      clients.map((c) =>
        c.modal.getByRole("button", { name: "Ready", exact: true }).evaluate((ready) =>
          // Rounded: Firefox's scroll offsets leave a tiny fraction.
          Math.round(
            ready.getBoundingClientRect().top -
              (document.querySelector("#multiplayer-modal code") as Element).getBoundingClientRect().top,
          ),
        ),
      ),
    );
  const topsBeforeBots = await readyTops();
  for (const [i, bot] of bots.entries()) {
    const slot = clients.length + i + 1;
    const difficulty = host.modal.getByLabel(`Bot difficulty for slot ${slot}`);
    await difficulty.selectOption(bot);
    await difficulty.locator("xpath=..").getByRole("button", { name: "Add bot" }).click();
    await expect(host.modal.getByText(`${slot} · Team 2 · Bot (${bot})`)).toBeVisible();
  }
  if (bots.length > 0) {
    for (const client of clients) {
      await expect(client.modal.getByText(/ · Team 2 · Bot \(/)).toHaveCount(bots.length);
    }
    // A slot that fills must not move the buttons below it: a click under way would miss them.
    expect(await readyTops(), "Ready stays where it was").toEqual(topsBeforeBots);
  }
  // A pick clears `ready`, so everyone picks before anyone readies.
  const leaderName = (id: string) => new RegExp(`· ${id} ·`, "i");
  for (const leader of leaders) await expect(host.modal.getByText(leaderName(leader)).first()).toBeVisible();
  for (const client of clients) {
    await client.modal.getByRole("button", { name: "Ready", exact: true }).click();
    await expect(client.modal.getByRole("button", { name: "Not ready" })).toBeVisible();
  }
  const launch = host.modal.getByRole("button", { name: "Launch", exact: true });
  await expect(launch).toBeEnabled();
  await launch.click();
  await expect.poll(() => reply?.descriptor, { message: "launch reply" }).toBeTruthy();
  return reply as unknown as Lobby;
}

/** The catch-up screen is gone, and what is drawn is the present: nothing left to remesh, the host's terrain. */
export async function expectWorldShown(host: Client, guest: Client, label: string): Promise<void> {
  await expect(guest.page.locator("#catch-up-screen"), label).toBeHidden();
  await expect(guest.page.locator("#boot"), label).toBeHidden();
  const read = () => {
    const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
    return { pending: fl.terrain.dirty.pending, drawCalls: fl.units.drawCalls, heights: Array.from(fl.sim.heights) };
  };
  await expect.poll(async () => (await guest.page.evaluate(read)).drawCalls, { message: label }).toBeGreaterThan(0);
  const shown = await guest.page.evaluate(read);
  expect(shown.pending, `${label}: chunks left to remesh`).toBe(0);
  expect(shown.heights, `${label}: terrain`).toEqual((await host.page.evaluate(read)).heights);
}

/** The guest is level with the host: every recent checkpoint agrees and its commands go through the relay again. */
export async function expectInControl(host: Client, guest: Client, offset: number, label: string): Promise<void> {
  const liveTick = await host.tick();
  await guest.waitForMatchTick(liveTick);
  const to = Math.ceil((liveTick + HASH_INTERVAL) / HASH_INTERVAL) * HASH_INTERVAL;
  const from = to - 2 * HASH_INTERVAL;
  expect(await guest.hashes(from, to), label).toEqual(await host.hashes(from, to));
  const cell = await guest.terraformByHub(offset);
  await host.waitForHeight(cell, await guest.heightAt(cell));
}

/** Value of a Prometheus sample of the relay or the api; `name` may include labels. */
export async function metric(service: "relay" | "api", name: string, at: Backend = SHARED): Promise<number> {
  const res = await fetch(`${service === "relay" ? at.relayUrl : at.apiUrl}/metrics`);
  const line = (await res.text()).split("\n").find((l) => l.startsWith(`faultline_${service}_${name} `));
  if (!line) throw new Error(`no metric ${name}`);
  return Number(line.split(" ")[1]);
}

export interface StoredResult {
  reason: string;
  winReason?: string;
  winnerTeam: number;
  tick: number;
  hash: number;
  started: boolean;
  desyncs?: { tick: number; slots: number[] }[];
  lockedSlots?: number[];
}

/** Every result line the api's match log holds for a match. */
export function loggedResults(matchId: string, at: Backend = SHARED): StoredResult[] {
  return readFileSync(join(at.apiDataDir, "matches.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id?: string; result?: StoredResult })
    .flatMap((l) => (l.id === matchId && l.result ? [l.result] : []));
}

/** The result the api wrote to its match log, once the relay has delivered it. */
export async function storedResult(matchId: string, at: Backend = SHARED): Promise<StoredResult> {
  await expect
    .poll(() => loggedResults(matchId, at).length, { message: "stored result", timeout: 30_000 })
    .toBeGreaterThan(0);
  return loggedResults(matchId, at)[0];
}

/** The official replay, once the relay has delivered it. */
export async function storedReplay(matchId: string, timeout = 30_000, at: Backend = SHARED): Promise<Uint8Array> {
  let body: Uint8Array | null = null;
  await expect
    .poll(
      async () => {
        const res = await fetch(`${at.apiUrl}/v1/replays/${matchId}`);
        if (res.ok) body = new Uint8Array(await res.arrayBuffer());
        return res.status;
      },
      { message: "stored replay", timeout },
    )
    .toBe(200);
  return body as unknown as Uint8Array;
}
