/**
 * runBatch: many matches across node:worker_threads (default: one per available core),
 * streaming each result as a JSONL line the moment it finishes. Results are returned in
 * spec order; each match is deterministic, so a batch is reproducible regardless of
 * scheduling.
 */
import { createWriteStream, type WriteStream } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { prepareMaps } from "./maps.ts";
import { type MatchResult, type MatchSpec, runMatch } from "./match.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

export interface BatchOptions {
  /** Worker threads; 0 = run in this thread. Default os.availableParallelism(). */
  workers?: number;
  /** Write each result as one JSON line to this file (streamed). */
  out?: string;
  /** Called per finished match (completion order). */
  onResult?: (r: MatchResult, done: number, total: number) => void;
  /** Strip timelines / replays from streamed lines and returned results to save memory. */
  compact?: boolean;
}

function compactResult(r: MatchResult): MatchResult {
  const { replay: _replay, timeline: _timeline, ...rest } = r;
  return { ...rest, timeline: [] };
}

export async function runBatch(specs: readonly MatchSpec[], opts: BatchOptions = {}): Promise<MatchResult[]> {
  const total = specs.length;
  const results = new Array<MatchResult>(total);
  const workers = Math.max(0, Math.min(opts.workers ?? availableParallelism(), total));
  const stream: WriteStream | null = opts.out ? createWriteStream(opts.out) : null;
  let done = 0;
  const accept = (i: number, raw: MatchResult) => {
    const r = opts.compact ? compactResult(raw) : raw;
    r.index = i;
    results[i] = r;
    done++;
    if (stream) stream.write(`${JSON.stringify(r)}\n`);
    opts.onResult?.(r, done, total);
  };
  try {
    if (workers === 0) {
      await prepareMaps(specs);
      for (let i = 0; i < total; i++) accept(i, runMatch(specs[i]));
    } else {
      await runPool(specs, workers, accept);
    }
  } finally {
    if (stream) await new Promise<void>((res) => stream.end(() => res()));
  }
  return results;
}

function runPool(specs: readonly MatchSpec[], n: number, accept: (i: number, r: MatchResult) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let next = 0;
    let live = n;
    let failed = false;
    const pool: Worker[] = [];
    const execArgv = process.features?.typescript
      ? process.execArgv
      : [...process.execArgv, "--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
    const feed = (w: Worker) => {
      if (failed) return;
      if (next >= specs.length) {
        w.postMessage({ type: "exit" } satisfies ToWorker);
        return;
      }
      const index = next++;
      w.postMessage({ type: "run", index, spec: specs[index] } satisfies ToWorker);
    };
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL("./worker.ts", import.meta.url), { execArgv });
      pool.push(w);
      w.on("message", (m: FromWorker) => {
        if (m.type === "error") {
          failed = true;
          for (const x of pool) void x.terminate();
          reject(new Error(`match ${m.index} failed in worker: ${m.message}`));
          return;
        }
        accept(m.index, m.result);
        feed(w);
      });
      w.on("error", (err) => {
        failed = true;
        for (const x of pool) void x.terminate();
        reject(err);
      });
      w.on("exit", () => {
        if (--live === 0 && !failed) resolve();
      });
      feed(w);
    }
  });
}
