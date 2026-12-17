/**
 * Debounced validation in a Web Worker. Only the newest request matters: while one runs, further
 * requests collapse into a single follow-up. Falls back to the main thread if workers are unavailable.
 */
import {
  encodeMap,
  type FairnessReport,
  type FaultlineMap,
  fairness,
  type MapIssue,
  validateMap,
} from "@faultline/map";
import type { ValidateRequest, ValidateResponse } from "./protocol.ts";

export interface ValidationResult {
  issues: MapIssue[];
  fairness: FairnessReport | null;
  ms: number;
  error?: string;
}

export class Validator {
  private worker: Worker | null = null;
  private seq = 0;
  private running = false;
  private queued = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private getMap: () => FaultlineMap;
  private onResult: (r: ValidationResult) => void;
  readonly delayMs: number;

  constructor(getMap: () => FaultlineMap, onResult: (r: ValidationResult) => void, delayMs = 400) {
    this.getMap = getMap;
    this.onResult = onResult;
    this.delayMs = delayMs;
    try {
      this.worker = new Worker(new URL("./validation.worker.ts", import.meta.url), { type: "module" });
      this.worker.onmessage = (e: MessageEvent<ValidateResponse>) => this.handle(e.data);
      this.worker.onerror = (e) => {
        console.warn("validation worker failed; using main thread", e);
        this.worker = null;
        this.running = false;
        this.request(0);
      };
    } catch {
      this.worker = null;
    }
  }

  /** Schedule a validation after the debounce delay (default) or immediately (0). */
  request(delay = this.delayMs): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, delay);
  }

  private run(): void {
    if (this.running) {
      this.queued = true;
      return;
    }
    const m = this.getMap();
    let bytes: Uint8Array;
    try {
      bytes = encodeMap(m);
    } catch (err) {
      this.onResult({ issues: [], fairness: null, ms: 0, error: `encode failed: ${(err as Error).message}` });
      return;
    }
    if (this.worker) {
      this.running = true;
      const req: ValidateRequest = { id: ++this.seq, bytes };
      this.worker.postMessage(req, [bytes.buffer]);
      return;
    }
    const t0 = performance.now();
    try {
      const issues = validateMap(m);
      let f: FairnessReport | null = null;
      try {
        f = fairness(m);
      } catch {
        f = null;
      }
      this.onResult({ issues, fairness: f, ms: performance.now() - t0 });
    } catch (err) {
      this.onResult({ issues: [], fairness: null, ms: 0, error: (err as Error).message });
    }
  }

  private handle(r: ValidateResponse): void {
    this.running = false;
    if (r.id === this.seq) {
      if (r.ok) this.onResult({ issues: r.issues, fairness: r.fairness, ms: r.ms });
      else this.onResult({ issues: [], fairness: null, ms: 0, error: r.error });
    }
    if (this.queued) {
      this.queued = false;
      this.run();
    }
  }

  dispose(): void {
    this.worker?.terminate();
  }
}
