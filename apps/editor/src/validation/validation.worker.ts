/** Runs validateMap + fairness off the main thread. */
import { decodeMap, fairness, validateMap } from "@faultline/map";
import type { ValidateRequest, ValidateResponse } from "./protocol.ts";

const ctx = self as unknown as {
  postMessage(m: ValidateResponse): void;
  onmessage: ((e: MessageEvent) => void) | null;
};

ctx.onmessage = (e: MessageEvent<ValidateRequest>) => {
  const { id, bytes } = e.data;
  const t0 = performance.now();
  try {
    const m = decodeMap(bytes);
    const issues = validateMap(m);
    let report = null;
    try {
      report = fairness(m);
    } catch {
      report = null; // e.g. missing hubs: validateMap already reports it
    }
    ctx.postMessage({ id, ok: true, issues, fairness: report, ms: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
