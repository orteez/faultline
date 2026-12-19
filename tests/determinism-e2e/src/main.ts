/**
 * Minimal browser page hosting the determinism replay worker (ADR-0020) and the
 * real `@faultline/sim/worker` bridge conformance check (FL-024 / ADR-0006).
 */
import {
  claimShared,
  type FromWorker,
  HASH_INTERVAL_TICKS,
  initShared,
  SHARED_SNAPSHOT_BYTES,
  type ToWorker,
} from "@faultline/sim";
import type { ReplayDocInput, ReplayRunOutput } from "./replay.worker.ts";

interface BridgeCheckResult {
  crossOriginIsolated: boolean;
  transport: "SharedArrayBuffer" | "transfer";
  ticks: number;
  hashes: { tick: number; hash: number }[];
  finalTick: number;
  entityCount: number;
  maxBridgeMs: number;
  snapshotCount: number;
}

declare global {
  interface Window {
    __runReplay: (doc: ReplayDocInput) => Promise<ReplayRunOutput>;
    __runBridgeCheck: (seed: number, ticks: number) => Promise<BridgeCheckResult>;
  }
}

let replaySeq = 0;

window.__runReplay = (doc: ReplayDocInput): Promise<ReplayRunOutput> => {
  const worker = new Worker(new URL("./replay.worker.ts", import.meta.url), {
    type: "module",
    name: "faultline-replay",
  });
  const id = ++replaySeq;
  return new Promise<ReplayRunOutput>((resolve, reject) => {
    worker.onmessage = (
      ev: MessageEvent<
        { type: "done"; id: number; result: ReplayRunOutput } | { type: "error"; id: number; message: string }
      >,
    ) => {
      const msg = ev.data;
      if (msg.id !== id) return;
      worker.terminate();
      if (msg.type === "done") resolve(msg.result);
      else reject(new Error(msg.message));
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(new Error(err.message || "replay worker error"));
    };
    worker.postMessage({ type: "run", id, doc });
  });
};

window.__runBridgeCheck = (seed: number, ticks: number): Promise<BridgeCheckResult> => {
  const worker = new Worker(new URL("./sim.worker.ts", import.meta.url), {
    type: "module",
    name: "faultline-bridge-check",
  });
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const sab = isolated ? new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES) : undefined;
  if (sab) initShared(sab);

  const expectedHashes = Math.floor(ticks / HASH_INTERVAL_TICKS);
  const hashes: { tick: number; hash: number }[] = [];
  let prevBuf: ArrayBuffer | null = null;
  let curBuf: ArrayBuffer | null = null;
  let finalTick = 0;
  let entityCount = 0;
  let maxBridgeMs = 0;
  let snapshotCount = 0;
  let done = false;

  const post = (msg: ToWorker, transfer: Transferable[] = []) => worker.postMessage(msg, transfer);

  return new Promise<BridgeCheckResult>((resolve, reject) => {
    const finish = () => {
      if (done) return;
      done = true;
      worker.terminate();
      hashes.sort((a, b) => a.tick - b.tick);
      resolve({
        crossOriginIsolated: isolated,
        transport: sab ? "SharedArrayBuffer" : "transfer",
        ticks,
        hashes,
        finalTick,
        entityCount,
        maxBridgeMs,
        snapshotCount,
      });
    };

    const fail = (message: string) => {
      if (done) return;
      done = true;
      worker.terminate();
      reject(new Error(message));
    };

    worker.onerror = (err) => fail(err.message || "sim worker error");
    worker.onmessage = (ev: MessageEvent<FromWorker>) => {
      const msg = ev.data;
      switch (msg.type) {
        case "ready":
          for (let t = 0; t < ticks; t++) post({ type: "turn", tick: t, commands: [] });
          return;
        case "snapshot": {
          const t0 = performance.now();
          if (msg.buffer) {
            const view = new Int32Array(msg.buffer);
            finalTick = view[0] ?? 0;
            entityCount = view[1] ?? 0;
            const toRelease = prevBuf;
            prevBuf = curBuf;
            curBuf = msg.buffer;
            if (toRelease) post({ type: "release", buffer: toRelease }, [toRelease]);
          } else if (sab) {
            const claimed = claimShared(sab);
            if (claimed) {
              finalTick = claimed.view[0] ?? 0;
              entityCount = claimed.view[1] ?? 0;
            }
          }
          const dt = performance.now() - t0;
          if (dt > maxBridgeMs) maxBridgeMs = dt;
          snapshotCount++;
          if (finalTick >= ticks && hashes.length >= expectedHashes) finish();
          return;
        }
        case "hash":
          hashes.push({ tick: msg.tick, hash: msg.hash });
          if (finalTick >= ticks && hashes.length >= expectedHashes) finish();
          return;
        case "error":
          fail(msg.message);
          return;
        default:
          return;
      }
    };

    post({
      type: "init",
      config: { seed },
      mode: "lockstep",
      localPlayer: 0,
      inputDelayTicks: 3,
      sab,
    });
  });
};
