import { describe, expect, it } from "vitest";
import { ApiClient, ApiError, apiErrorMessage, QueueController, type QueueTicket } from "../src/net/index.ts";

type Reply = QueueTicket | ApiError;

function setup(enter: Reply[], poll: Reply[]) {
  const calls: string[] = [];
  const statuses: (string | null)[] = [];
  const matched: string[] = [];
  const errors: string[] = [];
  const names: (string | undefined)[] = [];
  let due: { fn: () => void; ms: number } | null = null;
  const next = (list: Reply[]) => {
    const reply = list.shift();
    if (!reply) throw new Error("unscripted call");
    return reply instanceof ApiError ? Promise.reject(reply) : Promise.resolve(reply);
  };
  const queue = new QueueController({
    api: {
      ensureGuest: async (name) => {
        names.push(name);
        return { accountId: "a", token: "t" };
      },
      enterQueue: () => {
        calls.push("enter");
        return next(enter);
      },
      pollQueue: (id) => {
        calls.push(`poll ${id}`);
        return next(poll);
      },
      leaveQueue: async (id) => {
        calls.push(`leave ${id}`);
      },
    },
    timer: (fn, ms) => {
      due = { fn, ms };
      return () => {
        due = null;
      };
    },
    onStatus: (s) => statuses.push(s.busy),
    onMatched: (t) => matched.push(t.matchId),
    onError: (m) => errors.push(m),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    calls,
    statuses,
    matched,
    errors,
    names,
    async start(displayName?: string) {
      queue.start({ simVersion: 1, contentVersion: 1, displayName });
      await settle();
    },
    async tick() {
      const timer = due;
      due = null;
      timer?.fn();
      await settle();
      return timer?.ms;
    },
    queue,
  };
}

const queued = (queueId: string): QueueTicket => ({ status: "queued", queueId });
const found: QueueTicket = {
  status: "matched",
  matchId: "m9",
  relayUrl: "ws://r",
  ticket: "t",
  descriptor: {} as NonNullable<QueueTicket["descriptor"]>,
};

describe("QueueController", () => {
  it("queues as the typed name, also when it has to join again", async () => {
    const t = setup([queued("q1"), queued("q2")], [new ApiError(404, "queue_not_found")]);
    await t.start("Ada");
    await t.tick();
    await t.tick();
    expect(t.names).toEqual(["Ada", "Ada"]);
  });

  it("does not queue when cancelled before the guest is there", async () => {
    const t = setup([], []);
    const started = t.start("Ada");
    t.queue.cancel();
    await started;
    expect(t.calls).toEqual([]);
  });

  it("re-queues when the entry is gone", async () => {
    const t = setup([queued("q1"), queued("q2")], [new ApiError(404, "queue_not_found"), found]);
    await t.start();
    await t.tick();
    await t.tick();
    await t.tick();
    expect(t.calls).toEqual(["enter", "poll q1", "enter", "poll q2"]);
    expect(t.matched).toEqual(["m9"]);
  });

  it("waits as long as Retry-After says, showing the server is busy", async () => {
    const t = setup([new ApiError(503, "queue_full", 7), queued("q1")], [new ApiError(429, "rate_limited", 3), found]);
    await t.start();
    expect(t.statuses.at(-1)).toBe("Server busy — try again in 7 s.");
    expect(await t.tick()).toBe(7000);
    await t.tick();
    expect(await t.tick()).toBe(3000);
    expect(t.matched).toEqual(["m9"]);
    expect(t.errors).toEqual([]);
  });

  it("stops on a refusal and leaves the queue on cancel", async () => {
    const refused = setup([new ApiError(401, "invalid_token")], []);
    await refused.start();
    expect(refused.errors).toHaveLength(1);
    const t = setup([queued("q1")], []);
    await t.start();
    t.queue.cancel();
    expect(t.calls).toEqual(["enter", "leave q1"]);
    expect(await t.tick()).toBeUndefined();
  });
});

describe("api errors", () => {
  it("reads Retry-After and explains an expired lobby code", async () => {
    const api = new ApiClient({
      storage: null,
      fetchImpl: async () => new Response("rate_limited", { status: 429, headers: { "Retry-After": "12" } }),
    });
    const err = await api.getMatch("ABC").catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, retryAfterSeconds: 12 });
    expect(apiErrorMessage(new ApiError(404, "match_not_found"), "join")).toContain("expired");
    expect(apiErrorMessage(err, "join")).toBe("Server busy — try again in 12 s.");
  });
});
