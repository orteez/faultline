import { performance } from "node:perf_hooks";
import type { Sim } from "@faultline/sim";
import { newSim, newSimFromConfig } from "../sim-adapter.ts";
import type { Checkpoint, ReplayDoc } from "./format.ts";

export interface RunOptions {
  /** Override the replay's tick count. */
  ticks?: number;
  /** Record a hash every N ticks (default: replay hashInterval). Tick 0 and the final tick are always recorded. */
  every?: number;
  onCheckpoint?: (c: Checkpoint) => void;
}

export interface RunResult {
  ticks: number;
  finalHash: number;
  checkpoints: Checkpoint[];
  elapsedMs: number;
  ticksPerSec: number;
}

export function createSim(doc: ReplayDoc): Sim {
  return doc.match ? newSimFromConfig(doc.match.simConfig) : newSim(doc.seed, doc.config);
}

/** Headless run of a replay document. Wall-clock is measured here (devkit), never inside the sim. */
export function runDoc(doc: ReplayDoc, opts: RunOptions = {}): RunResult {
  const ticks = opts.ticks ?? doc.ticks;
  const every = opts.every ?? doc.hashInterval;
  const sim = createSim(doc);
  for (const t of doc.commands) if (t.tick < ticks) sim.enqueue(t.tick, t.commands);
  const checkpoints: Checkpoint[] = [];
  const record = () => {
    const c = { tick: sim.tick, hash: sim.stateHash() };
    checkpoints.push(c);
    opts.onCheckpoint?.(c);
  };
  record();
  const t0 = performance.now();
  let measured = 0;
  while (sim.tick < ticks) {
    const s = performance.now();
    sim.step();
    measured += performance.now() - s;
    if (sim.tick % every === 0 || sim.tick === ticks) record();
  }
  const elapsedMs = performance.now() - t0;
  return {
    ticks,
    finalHash: checkpoints[checkpoints.length - 1].hash,
    checkpoints,
    elapsedMs,
    ticksPerSec: measured > 0 ? (ticks * 1000) / measured : Number.POSITIVE_INFINITY,
  };
}

export interface CheckpointMismatch {
  tick: number;
  expected: number;
  actual: number | undefined;
}

export function compareCheckpoints(
  expected: readonly Checkpoint[],
  actual: readonly Checkpoint[],
): CheckpointMismatch[] {
  const got = new Map(actual.map((c) => [c.tick, c.hash]));
  const out: CheckpointMismatch[] = [];
  for (const c of expected) {
    const a = got.get(c.tick);
    if (a !== c.hash) out.push({ tick: c.tick, expected: c.hash, actual: a });
  }
  return out;
}
