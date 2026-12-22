import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BotContext, BotView, getBot } from "@faultline/arena/bots";
import { mix32, Rng } from "@faultline/fixed";
import { type MatchDescriptor, PROCEDURAL_MAP_ID, type Replay } from "@faultline/protocol";
import type { FromWorker, SimConfig, ToWorker } from "@faultline/sim";
import { type BotFactory, type HostEnv, SimHost } from "@faultline/sim/worker";
import { describe, expect, it } from "vitest";
import { decodeClientMap, type LoadedClientMap, STARTER_MAP_IDS } from "../src/map-loader.ts";
import {
  buildReplay,
  decodeReplayFile,
  encodeReplayFile,
  loadReplayMatch,
  OLD_REPLAY_MESSAGE,
  type ReplayMatch,
} from "../src/replay/flr.ts";
import { ReplayStore, UNSUPPORTED_REPLAY_LABEL } from "../src/replay/replay-store.ts";
import { SimClient } from "../src/sim-client.ts";
import { matchConfig, proposeDescriptor } from "../src/sim-config.ts";

const mapBytes = (id: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "../../../maps", `${id}.fmap`)));
const loadMap = async (id: string): Promise<LoadedClientMap> => decodeClientMap(mapBytes(id));

const bots: BotFactory = (slot, name, seed) => {
  const bot = getBot(name);
  const ctx: BotContext = { rng: new Rng(mix32(seed ^ Math.imul(slot + 1, 0x9e3779b9))), params: {}, mem: {} };
  return (sim) => bot(new BotView(sim, slot), ctx);
};

/** A SimClient over an in-process SimHost with a fake clock. */
function startClient(config: SimConfig, opts: ConstructorParameters<typeof SimClient>[2] = {}) {
  let now = 0;
  let seq = 0;
  let timers: { id: number; at: number; fn: () => void }[] = [];
  const env: HostEnv = {
    now: () => now,
    wake: (fn, ms) => {
      timers.push({ id: ++seq, at: now + ms, fn });
      return seq;
    },
    cancel: (handle) => {
      timers = timers.filter((t) => t.id !== handle);
    },
    post: (msg) => worker.onmessage?.({ data: msg } as MessageEvent<FromWorker>),
  };
  const host = new SimHost(env, bots);
  const worker = {
    onmessage: null as ((ev: MessageEvent<FromWorker>) => void) | null,
    postMessage: (msg: ToWorker) => host.handle(msg),
    terminate: () => {},
  };
  const client = new SimClient(config, 0, { ...opts, forceTransfer: true, worker: worker as unknown as Worker });
  const runUntilTick = (tick: number) => {
    while ((host.sim?.tick ?? 0) < tick && !client.replayMismatch) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = timers.shift();
      if (!next) break;
      now = Math.max(now, next.at);
      next.fn();
    }
  };
  /** Runs whatever is still armed for another minute of fake time. */
  const idle = () => {
    const end = now + 60_000;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      now = Math.max(now, next.at);
      next.fn();
    }
  };
  return { client, host, runUntilTick, idle };
}

const startReplay = (match: ReplayMatch) =>
  startClient(match.config, {
    replayTurns: match.replay.turns,
    replayCheckpoints: match.checkpoints,
    replayEndTick: match.replay.endTick,
  });

function describeMatch(mapId: string, map: LoadedClientMap | null, fog = false): MatchDescriptor {
  const leaders = ["kade", "vex", "rook", "sylva"];
  return proposeDescriptor({
    matchId: "local",
    seed: 4242,
    map: map ? { id: map.id, hash: map.hash } : { id: mapId, hash: 0 },
    slots: leaders.slice(0, map?.players ?? 2).map((leader, i) => ({ leader, team: i % 2 })),
    disasters: "chaos",
    bot: "rush",
    fog,
  });
}

/** Plays a bot match in the worker host, as the client does, and returns its replay file. */
async function record(mapId: string, ticks: number, fog = false) {
  const map = mapId === PROCEDURAL_MAP_ID ? null : await loadMap(mapId);
  const descriptor = describeMatch(mapId, map, fog);
  const { client, host, runUntilTick } = startClient(matchConfig(descriptor, map), {
    aiPlayers: descriptor.slots.map((s) => ({ slot: s.slot, bot: "rush", intervalTicks: 10 })),
    biome: map?.biome,
  });
  runUntilTick(ticks);
  const data = await client.exportReplay();
  const replay = buildReplay(descriptor, data, { outcome: client.matchState?.outcome, startedAtUnixMs: 1 });
  const hashAtEnd = host.sim?.stateHash();
  return { replay, file: await encodeReplayFile(replay), hashAtEnd };
}

describe("record then play back (ADR-0027)", () => {
  it.each(STARTER_MAP_IDS)(
    "%s: non-default leaders and disasters, every checkpoint, seeking",
    async (mapId) => {
      const { replay, file, hashAtEnd } = await record(mapId, 1500);
      expect(replay.turns.length).toBeGreaterThan(0);
      expect(replay.descriptor.rules.disasters).toBe("chaos");

      const match = await loadReplayMatch(file, { loadMap });
      expect(match.replay).toEqual(replay);
      const { client, host, runUntilTick, idle } = startReplay(match);
      runUntilTick(replay.endTick);
      expect(client.replayMismatch).toBeNull();
      expect(host.sim?.tick).toBe(replay.endTick);
      expect(host.sim?.stateHash()).toBe(hashAtEnd);
      idle();
      expect(host.sim?.tick).toBe(replay.endTick); // stops at the end

      const back = await client.seekReplay(700);
      expect(back.tick).toBe(700);
      runUntilTick(replay.endTick);
      expect(host.sim?.stateHash()).toBe(hashAtEnd);
      const forward = await client.seekReplay(1350);
      expect(forward.tick).toBe(1350);
      expect((await client.seekReplay(99_999)).hash).toBe(hashAtEnd);
      expect(client.replayMismatch).toBeNull();
    },
    60_000,
  );
});

describe("fog of war (ADR-0033)", () => {
  it("is carried in the file, so a fog match plays back to the same hash", async () => {
    const { replay, file, hashAtEnd } = await record("sunlit-canyon", 600, true);
    const match = await loadReplayMatch(file, { loadMap });
    expect(match.config.fog).toBe(true);
    const { client, host, runUntilTick } = startReplay(match);
    runUntilTick(replay.endTick);
    expect(client.replayMismatch).toBeNull();
    expect(host.sim?.stateHash()).toBe(hashAtEnd);
  }, 60_000);
});

describe("playback refusals", () => {
  const tamper = async (change: (replay: Replay) => void) => {
    const { replay } = await record(PROCEDURAL_MAP_ID, 200);
    change(replay);
    return encodeReplayFile(replay);
  };

  it("refuses another version triple, naming the one needed", async () => {
    const file = await tamper((r) => {
      r.descriptor.versions.protocol += 1;
    });
    await expect(loadReplayMatch(file)).rejects.toThrow(/needs Faultline sim \d+ \/ protocol \d+/);
  });

  it("refuses a map whose hash differs, or that is not available", async () => {
    const { file } = await record("sunlit-canyon", 100);
    await expect(loadReplayMatch(file, { loadMap: async () => loadMap("crystal-marsh") })).rejects.toThrow(
      /not available/,
    );
    await expect(
      loadReplayMatch(file, { loadMap: async (id) => ({ ...(await loadMap(id)), hash: 1 }) }),
    ).rejects.toThrow(/differs/);
    await expect(loadReplayMatch(file, { loadMap: async () => null })).rejects.toThrow(/not available/);
  });

  it("plays a map embedded in the file", async () => {
    const { replay, hashAtEnd } = await record("sunlit-canyon", 200);
    const file = await encodeReplayFile({ ...replay, map: mapBytes("sunlit-canyon") });
    const match = await loadReplayMatch(file, { loadMap: async () => null });
    const { host, client, runUntilTick } = startReplay(match);
    runUntilTick(replay.endTick);
    expect(client.replayMismatch).toBeNull();
    expect(host.sim?.stateHash()).toBe(hashAtEnd);
  });

  it("reports a wrong tick-0 hash before anything is shown", async () => {
    const file = await tamper((r) => {
      r.checkpoints[0].hash = (r.checkpoints[0].hash ^ 1) >>> 0;
    });
    const { client, host, idle } = startReplay(await loadReplayMatch(file));
    expect(client.replayMismatch?.tick).toBe(0);
    idle();
    expect(host.sim?.tick).toBe(0);
    expect(client.hasSnapshot).toBe(false);
  });

  it("stops at a wrong checkpoint, while playing and while seeking", async () => {
    let bad = 0;
    const file = await tamper((r) => {
      bad = r.checkpoints[3].tick;
      r.checkpoints[3].hash = (r.checkpoints[3].hash ^ 1) >>> 0;
    });
    const match = await loadReplayMatch(file);

    const played = startReplay(match);
    played.runUntilTick(200);
    played.idle();
    expect(played.client.replayMismatch?.tick).toBe(bad);
    expect(played.host.sim?.tick).toBe(bad);

    const sought = startReplay(match);
    const res = await sought.client.seekReplay(200);
    expect(sought.client.replayMismatch?.tick).toBe(bad);
    expect(res.tick).toBe(0);
  });

  it("labels a faultline-golden@1 JSON replay as unsupported", async () => {
    const json = new TextEncoder().encode('  {"format":"faultline-golden@1","seed":1}');
    await expect(decodeReplayFile(json)).rejects.toThrow(OLD_REPLAY_MESSAGE);

    const store = new ReplayStore({ forceMemory: true });
    const meta = { savedAtMs: 1, mapId: "sunlit-canyon", mode: "1v1", ticks: 1, seed: 1, bytes: 1 };
    await store.save({ ...meta, id: "old", name: "Old match", json: "{}" });
    expect((await store.list())[0].name).toBe(`${UNSUPPORTED_REPLAY_LABEL} Old match`);
    expect((await store.get("old"))?.name).toBe("Old match");
  });

  it("refuses to record a match that resynced from a snapshot", async () => {
    const descriptor = describeMatch(PROCEDURAL_MAP_ID, null);
    const { client, runUntilTick } = startClient(matchConfig(descriptor, null));
    runUntilTick(50);
    const snap = await client.captureState();
    await client.restoreState(snap.snapshot);
    const data = await client.exportReplay();
    expect(() => buildReplay(descriptor, data)).toThrow(/resynced/);

    // A rebuild from tick 0 records everything again, tick 0 included.
    client.restore({ snapshot: null });
    const again = await client.exportReplay();
    expect(again.checkpoints[0].tick).toBe(0);
    expect(() => buildReplay(descriptor, again)).not.toThrow();
  });
});
