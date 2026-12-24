/**
 * A live 3v3 on the real api and relay, played from Node: six sockets, one sim and the arena's bots. The bots keep
 * their armies at home and ignore control points, so that the match lasts and the armies stay large. A browser can
 * take over slot 0 with its resume token.
 */
import { type BotContext, BotView, botSeed, getBot, loadMap } from "@faultline/arena";
import { CONTENT_VERSION } from "@faultline/content";
import { Rng } from "@faultline/fixed";
import {
  type Command,
  decodeMessage,
  encodeMessage,
  type MatchDescriptor,
  MsgType,
  makeHello,
  PROTOCOL_VERSION,
  simConfigFromDescriptor,
} from "@faultline/protocol";
import { SIM_VERSION, Sim, type SimConfig } from "@faultline/sim";

export const MAP_ID = "overgrown-city";
const LEADERS = ["terra", "mara", "rook", "sylva", "kade", "vex"];
const BOT = "easy";
/** Never push; defend when threatened. */
const BOT_PARAMS = { pushTick: 1e9, pushSize: 30 };
/** The arena's default think cadence. */
const BOT_INTERVAL = 10;
const HASH_INTERVAL = 50;

async function call<T>(url: string, method: string, token: string | null, body?: unknown): Promise<T> {
  for (;;) {
    const res = await fetch(url, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000 * (Number(res.headers.get("Retry-After")) || 5)));
      continue;
    }
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }
}

/** Six guests, reused by every match so that the api's per-address limits are not reached. */
export async function createGuests(apiUrl: string): Promise<string[]> {
  const tokens: string[] = [];
  for (let i = 0; i < LEADERS.length; i++) {
    const g = await call<{ token: string }>(`${apiUrl}/v1/guests`, "POST", null, { displayName: `bot${i}` });
    tokens.push(g.token);
  }
  return tokens;
}

export interface ResumeRecord {
  matchId: string;
  relayUrl: string;
  token: string;
  playerId: number;
  simVersion: number;
  contentVersion: number;
  resumeToken: string;
}

export interface LoggedTurn {
  tick: number;
  commands: Command[];
}

export class BotMatch {
  readonly turns: LoggedTurn[] = [];
  readonly hashes = new Map<number, number>();
  error: Error | null = null;
  private readonly sockets: (WebSocket | null)[] = [];
  private delay = 3;
  private ping: ReturnType<typeof setInterval> | undefined;
  private sim!: Sim;
  private config!: SimConfig;
  private bots: { view: BotView; ctx: BotContext }[] = [];
  private matchId = "";
  private relayUrl = "";
  private resumeToken = "";

  static async start(apiUrl: string, guests: readonly string[]): Promise<BotMatch> {
    const match = new BotMatch();
    const versions = { sim: SIM_VERSION, protocol: PROTOCOL_VERSION, content: CONTENT_VERSION };
    const lobby = await call<{ matchId: string; joinCode: string }>(`${apiUrl}/v1/matches`, "POST", guests[0], {
      versions,
      leader: LEADERS[0],
      mode: "3v3",
      mapId: MAP_ID,
    });
    const path = `${apiUrl}/v1/matches/${lobby.joinCode}`;
    for (let i = 1; i < guests.length; i++) {
      await call(`${path}/join`, "POST", guests[i], { versions, leader: LEADERS[i] });
    }
    for (const g of guests) await call(`${path}/ready`, "POST", g);
    type Grant = { relayUrl: string; ticket: string; descriptor: MatchDescriptor };
    const grants: Grant[] = [await call<Grant>(`${path}/launch`, "POST", guests[0])];
    for (let i = 1; i < guests.length; i++) grants.push(await call<Grant>(path, "GET", guests[i]));

    const map = await loadMap(new URL(`../../../maps/${MAP_ID}.fmap`, import.meta.url).pathname);
    match.matchId = lobby.matchId;
    match.relayUrl = grants[0].relayUrl;
    match.config = simConfigFromDescriptor(grants[0].descriptor, { sim: map.sim, biome: MAP_ID }) as SimConfig;
    match.sim = new Sim(match.config);
    match.bots = LEADERS.map((_, p) => ({
      // No control points: holding them ends a bot match at ten minutes.
      view: Object.assign(new BotView(match.sim, p), { controlPoints: () => [] }),
      ctx: { rng: new Rng(botSeed(match.config.seed, p)), params: BOT_PARAMS, mem: {} },
    }));
    for (let slot = 0; slot < grants.length; slot++) await match.connect(slot, grants[slot].ticket);
    const setup = match.sim.stateHash();
    match.hashes.set(0, setup);
    for (let slot = 0; slot < grants.length; slot++) {
      match.send(slot, encodeMessage({ type: MsgType.Hash, tick: 0, hash: setup }));
    }
    match.ping = setInterval(() => {
      for (let slot = 0; slot < match.sockets.length; slot++) {
        match.send(slot, encodeMessage({ type: MsgType.Ping, nonce: 1 }));
      }
    }, 1000);
    return match;
  }

  private connect(slot: number, ticket: string): Promise<void> {
    const ws = new WebSocket(`${this.relayUrl}?match=${this.matchId}`);
    ws.binaryType = "arraybuffer";
    this.sockets[slot] = ws;
    return new Promise((resolve, reject) => {
      ws.onopen = () =>
        ws.send(
          JSON.stringify(
            makeHello({
              simVersion: SIM_VERSION,
              contentVersion: CONTENT_VERSION,
              matchId: this.matchId,
              token: ticket,
              clientBuild: "rejoin-budget",
              playerId: slot,
            }),
          ),
        );
      ws.onerror = () => reject(new Error(`slot ${slot}: socket error`));
      ws.onmessage = ({ data }) => {
        if (typeof data === "string") {
          const msg = JSON.parse(data) as { type: string; resumeToken: string; ticks: number; reason: string };
          if (msg.type === "welcome") {
            if (slot === 0) this.resumeToken = msg.resumeToken;
            resolve();
          } else if (msg.type === "reject") reject(new Error(`slot ${slot}: ${msg.reason}`));
          else if (msg.type === "inputDelay") this.delay = msg.ticks;
          else if (msg.type === "matchEnd") this.error ??= new Error(`match ended at ${this.tick}: ${msg.reason}`);
          return;
        }
        // The last slot is never handed over, so its turns drive the sim.
        if (slot !== LEADERS.length - 1) return;
        const frame = decodeMessage(new Uint8Array(data as ArrayBuffer));
        if (frame.type === MsgType.Turn) this.onTurn(frame.tick, frame.commands);
      };
    });
  }

  private onTurn(tick: number, commands: Command[]): void {
    const sim = this.sim;
    if (tick !== sim.tick) {
      this.error ??= new Error(`turn ${tick} arrived at sim tick ${sim.tick}`);
      return;
    }
    if (commands.length > 0) this.turns.push({ tick, commands });
    sim.step(commands);
    if (sim.tick % HASH_INTERVAL === 0) {
      const hash = sim.stateHash();
      this.hashes.set(sim.tick, hash);
      for (let slot = 0; slot < this.sockets.length; slot++) {
        this.send(slot, encodeMessage({ type: MsgType.Hash, tick: sim.tick, hash }));
      }
    }
    for (let p = 0; p < this.bots.length; p++) {
      if (!this.sockets[p] || sim.tick % BOT_INTERVAL !== p || sim.players.eliminated[p]) continue;
      const out = getBot(BOT)(this.bots[p].view, this.bots[p].ctx).map((c) => ({ ...c, player: p }));
      for (let i = 0; i < out.length; i += 16) {
        this.send(
          p,
          encodeMessage({ type: MsgType.Submit, targetTick: sim.tick + this.delay, commands: out.slice(i, i + 16) }),
        );
      }
    }
  }

  private send(slot: number, data: Uint8Array): void {
    const ws = this.sockets[slot];
    if (ws?.readyState === WebSocket.OPEN) ws.send(data as Uint8Array<ArrayBuffer>);
  }

  get tick(): number {
    return this.sim.tick;
  }

  /** Units and all entities alive now. */
  army(): { units: number; entities: number } {
    const e = this.sim.world.entities;
    let units = 0;
    let entities = 0;
    for (let id = 0; id < e.highWater; id++) {
      if (!e.alive[id]) continue;
      entities++;
      if (e.isUnit(id)) units++;
    }
    return { units, entities };
  }

  /** Drops slot 0 and returns what a browser needs to resume it. */
  releaseSlot0(): ResumeRecord {
    this.sockets[0]?.close();
    this.sockets[0] = null;
    return {
      matchId: this.matchId,
      relayUrl: this.relayUrl,
      token: "",
      playerId: 0,
      simVersion: SIM_VERSION,
      contentVersion: CONTENT_VERSION,
      resumeToken: this.resumeToken,
    };
  }

  /** The bare step loop over the first `ticks` turns in this Node process: sim cost without transport or browser. */
  bareRebuildMs(ticks: number): number {
    const sim = new Sim(this.config);
    for (const t of this.turns) if (t.tick < ticks) sim.enqueue(t.tick, t.commands);
    const t0 = performance.now();
    while (sim.tick < ticks) sim.step();
    const ms = performance.now() - t0;
    if (this.hashes.get(ticks) !== undefined && sim.stateHash() !== this.hashes.get(ticks)) {
      throw new Error(`bare rebuild diverged at ${ticks}`);
    }
    return ms;
  }

  close(): void {
    clearInterval(this.ping);
    for (const ws of this.sockets) ws?.close();
    this.sockets.length = 0;
  }
}
