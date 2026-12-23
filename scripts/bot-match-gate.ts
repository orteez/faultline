/**
 * The bot-match half of the desync gate (ROADMAP v0.3): 10,000 headless matches a night. Each match is played by
 * the arena's bots, then re-simulated from its command log alone, as a lockstep client that only receives turns
 * would. The two must agree at every checkpoint. This runs one engine; the nightly corpus covers the others.
 *
 * Usage:
 *   node scripts/bot-match-gate.ts [--matches N] [--seed-offset N] [--shard i/n]
 */
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createMatchSim, type MatchSpec, runMatch } from "../packages/arena/src/match.ts";

const HASH_INTERVAL = 50;
const LEADERS = ["terra", "rook", "kade", "sylva", "mara", "vex"];
const BOTS = ["easy", "normal", "hard", "brutal", "rush", "boom", "turtle", "terraformer"];

/** Match `i`: leader pairs cycle fastest, then bot pairs; every fourth match has fog and every fifth is 2v2. */
function spec(i: number, offset: number): MatchSpec {
  const players = Array.from({ length: i % 5 === 4 ? 4 : 2 }, (_, p) => ({
    leader: LEADERS[(p === 0 ? i : i + p + Math.floor(i / 6)) % LEADERS.length],
    bot: BOTS[(Math.floor(i / 36) + p * (1 + (i % 7))) % BOTS.length],
  }));
  return { seed: (offset * 100_003 + i) >>> 0, players, fog: i % 4 === 3 };
}

/** Returns why the two runs differ, or null. */
function check(match: MatchSpec): { ticks: number; problem: string | null } {
  const played = runMatch({ ...match, recordReplay: true, hashEvery: HASH_INTERVAL });
  const { sim } = createMatchSim(match);
  for (const t of played.replay?.turns ?? []) sim.enqueue(t.tick, t.commands);
  for (const { tick, hash } of played.hashes ?? []) {
    while (sim.tick < tick) sim.step();
    if (sim.stateHash() !== hash) return { ticks: tick, problem: `hashes differ at tick ${tick}` };
  }
  while (sim.tick < played.endTick) sim.step();
  const same = sim.stateHash() === played.finalHash;
  return { ticks: played.endTick, problem: same ? null : "final hashes differ" };
}

interface Job {
  offset: number;
  indices: number[];
}

function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : (process.argv[at + 1] ?? "");
}

if (!isMainThread) {
  const { offset, indices } = workerData as Job;
  for (const i of indices) {
    const match = spec(i, offset);
    parentPort?.postMessage({ i, match, ...check(match) });
  }
} else {
  const matches = Number(flag("matches", "10000"));
  const offset = Number(flag("seed-offset", "0"));
  const [shard, shards] = flag("shard", "1/1").split("/").map(Number);
  if (!(matches >= 1 && shard >= 1 && shard <= shards)) throw new Error("bad --matches or --shard");

  const mine: number[] = [];
  for (let i = shard - 1; i < matches; i += shards) mine.push(i);
  const workers = Math.min(availableParallelism(), mine.length);
  const started = Date.now();
  let done = 0;
  let ticks = 0;
  const failures: string[] = [];

  await Promise.all(
    Array.from({ length: workers }, (_, w) => {
      const job: Job = { offset, indices: mine.filter((_, n) => n % workers === w) };
      const worker = new Worker(import.meta.filename, { workerData: job });
      worker.on("message", (m: { i: number; match: MatchSpec; ticks: number; problem: string | null }) => {
        done++;
        ticks += m.ticks;
        if (m.problem) failures.push(`match ${m.i}: ${m.problem} ${JSON.stringify(m.match)}`);
        if (done % 250 === 0) console.info(`${done}/${mine.length} matches`);
      });
      return new Promise<void>((resolve, reject) => {
        worker.on("error", reject);
        worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`))));
      });
    }),
  );

  for (const f of failures.slice(0, 20)) console.error(f);
  const seconds = Math.round((Date.now() - started) / 1000);
  console.info(`${done} matches, ${ticks} ticks, ${failures.length} desyncs, ${seconds} s on ${workers} workers`);
  if (failures.length > 0 || done !== mine.length) process.exitCode = 1;
}
