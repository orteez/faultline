/**
 * Quick-play queue (ADR-0031): poll until matched, re-queue when the entry is gone, back off when the api is busy.
 * A queue entry expires 10 s after its last poll, so timers must keep running in hidden tabs.
 */
import {
  type ApiClient,
  ApiError,
  apiErrorMessage,
  type EnterQueueOptions,
  type Grant,
  grantOf,
  isServerBusy,
  type QueueTicket,
} from "./api-client.ts";

export const QUEUE_POLL_MS = 1500;
const DEFAULT_BUSY_WAIT_S = 5;
const MAX_CONSECUTIVE_FAILURES = 20;

/** Schedules `fn` and returns a cancel function. */
export type QueueTimer = (fn: () => void, ms: number) => () => void;

export function workerTimer(): QueueTimer {
  if (typeof Worker === "undefined") {
    return (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    };
  }
  let worker: Worker | null = null;
  let nextId = 0;
  const pending = new Map<number, () => void>();
  return (fn, ms) => {
    if (!worker) {
      worker = new Worker(new URL("./timer.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (ev: MessageEvent<number>) => {
        const due = pending.get(ev.data);
        pending.delete(ev.data);
        due?.();
      };
    }
    const id = ++nextId;
    pending.set(id, fn);
    worker.postMessage({ id, ms });
    return () => {
      pending.delete(id);
    };
  };
}

export interface QueueControllerOptions {
  api: Pick<ApiClient, "ensureGuest" | "enterQueue" | "pollQueue" | "leaveQueue">;
  timer?: QueueTimer;
  /** `busy` is set while waiting out a 429/503. */
  onStatus: (status: { busy: string | null }) => void;
  onMatched: (ticket: QueueTicket & Grant & { matchId: string }) => void;
  onError: (message: string) => void;
}

export class QueueController {
  private readonly opts: QueueControllerOptions;
  private readonly timer: QueueTimer;
  private cancelTimer: (() => void) | null = null;
  private queueId: string | null = null;
  private failures = 0;
  /** Bumped on start and cancel so that replies from an older search are dropped. */
  private generation = 0;

  constructor(opts: QueueControllerOptions) {
    this.opts = opts;
    this.timer = opts.timer ?? workerTimer();
  }

  start(request: EnterQueueOptions): void {
    this.cancel();
    this.failures = 0;
    void this.enter(request, this.generation);
  }

  cancel(): void {
    this.generation++;
    this.cancelTimer?.();
    this.cancelTimer = null;
    const id = this.queueId;
    this.queueId = null;
    if (id) void this.opts.api.leaveQueue(id).catch(() => {});
  }

  private async enter(request: EnterQueueOptions, generation: number): Promise<void> {
    try {
      // The api takes the name from the guest token.
      await this.opts.api.ensureGuest(request.displayName ?? "");
      if (generation !== this.generation) return;
      const ticket = await this.opts.api.enterQueue(request);
      if (generation !== this.generation) {
        if (ticket.queueId) void this.opts.api.leaveQueue(ticket.queueId).catch(() => {});
        return;
      }
      this.accept(request, ticket, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this.retry(err, () => void this.enter(request, generation));
    }
  }

  private async poll(request: EnterQueueOptions, generation: number): Promise<void> {
    const id = this.queueId;
    if (!id) return;
    try {
      const ticket = await this.opts.api.pollQueue(id);
      if (generation !== this.generation) return;
      this.accept(request, ticket, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      if (err instanceof ApiError && err.status === 404) {
        // Expired, or the api restarted: join the queue again.
        this.queueId = null;
        this.later(() => void this.enter(request, generation), QUEUE_POLL_MS);
        return;
      }
      this.retry(err, () => void this.poll(request, generation));
    }
  }

  private accept(request: EnterQueueOptions, ticket: QueueTicket, generation: number): void {
    this.failures = 0;
    const grant = grantOf(ticket);
    if (ticket.status === "matched" && ticket.matchId && grant) {
      this.generation++;
      this.queueId = null;
      this.opts.onMatched({ ...ticket, ...grant, matchId: ticket.matchId });
      return;
    }
    this.queueId = ticket.queueId ?? this.queueId;
    this.opts.onStatus({ busy: null });
    this.later(() => void this.poll(request, generation), QUEUE_POLL_MS);
  }

  private retry(err: unknown, again: () => void): void {
    if (isServerBusy(err)) {
      this.opts.onStatus({ busy: apiErrorMessage(err, "queue") });
      this.later(again, (err.retryAfterSeconds ?? DEFAULT_BUSY_WAIT_S) * 1000);
      return;
    }
    const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
    if (refused || ++this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.cancel();
      this.opts.onError(apiErrorMessage(err, "queue"));
      return;
    }
    this.later(again, QUEUE_POLL_MS);
  }

  private later(fn: () => void, ms: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.timer(fn, ms);
  }
}
