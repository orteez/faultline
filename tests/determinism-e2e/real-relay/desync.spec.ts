/** ADR-0029 §8. A desync is injected into one client's turn stream; neither relay nor client is modified. */
import { type Browser, expect, test } from "@playwright/test";
import { Client, launchLobby, metric, storedReplay, storedResult } from "./harness.ts";

/**
 * Lets the test hand one client's sim worker an extra command in a single turn: player 0 becomes AI-controlled in
 * that client's simulation only. Turns replayed by a resync are not touched.
 */
function injectable(): void {
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
    const msg = args[0] as { type?: string; commands?: unknown[] };
    const w = window as unknown as { __injectDesync?: boolean };
    if (w.__injectDesync && msg?.type === "turn") {
      w.__injectDesync = false;
      args[0] = { ...msg, commands: [...(msg.commands ?? []), { kind: 8, player: 0xff, slot: 0, mode: 1 }] };
    }
    return post.apply(this, args);
  } as Worker["postMessage"];
}

const inject = (c: Client) =>
  c.page.evaluate(() => {
    (window as unknown as { __injectDesync: boolean }).__injectDesync = true;
  });

/** Four clients at tick 120; the third, in slot 2, can be made to diverge. */
async function start2v2(browser: Browser): Promise<Client[]> {
  const clients: Client[] = [];
  for (const [i, label] of ["host", "p1", "outlier", "p3"].entries()) {
    clients.push(await Client.open(browser, label, i === 2 ? { initScript: injectable } : {}));
  }
  await launchLobby(clients, "2v2", ["terra", "mara", "rook", "vex"]);
  await Promise.all(clients.map((c) => c.waitForMatchTick(120)));
  return clients;
}

test("1v1: no majority, so the match ends as no contest and both clients report", async ({ browser }) => {
  const desyncs = await metric("relay", "desyncs_total");
  const reports = await metric("api", "desync_reports_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest", { initScript: injectable });
  const { matchId } = await launchLobby([host, guest], "1v1", ["terra", "vex"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(120)));
  await inject(guest);

  for (const c of [host, guest]) {
    await expect(c.page.getByText("Match ended — the games went out of sync (no contest).")).toBeVisible();
  }
  expect(await metric("relay", "desyncs_total")).toBe(desyncs + 1);
  await expect.poll(() => metric("api", "desync_reports_total"), { message: "both reports" }).toBe(reports + 2);
  const result = await storedResult(matchId);
  expect(result).toMatchObject({ reason: "desync", winnerTeam: -1, started: true });
  expect(result.desyncs?.[0]?.slots).toEqual([0, 1]);
  expect((await storedReplay(matchId)).byteLength).toBeGreaterThan(0);

  // Turns stop: neither side plays on in its own game.
  const ticks = await Promise.all([host.tick(), guest.tick()]);
  await host.page.waitForTimeout(2000);
  expect(await Promise.all([host.tick(), guest.tick()])).toEqual(ticks);
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});

test("2v2: the outlier is resynced once, then the AI keeps the slot", async ({ browser }) => {
  const desyncs = await metric("relay", "desyncs_total");
  const clients = await start2v2(browser);
  const [host, , outlier] = clients;
  // Handovers as the relay wrote them into the turns. The AI may hold the slot for too short a time to show in the
  // match state, which the worker publishes every fourth tick.
  const taken = { slot: 2, ai: true };
  const returned = { slot: 2, ai: false };
  await inject(outlier);
  await expect.poll(() => host.controls, { message: "taken over and handed back" }).toEqual([taken, returned]);
  await expect.poll(() => outlier.resumeStates.length, { message: "resync" }).toBe(1);

  /** All four simulations agree at every checkpoint from the next one on. */
  const expectAgreement = async () => {
    const from = (await host.tick()) + 50;
    const to = Math.ceil((from + 100) / 50) * 50;
    const [first, ...rest] = await Promise.all(clients.map((c) => c.hashes(from, to)));
    for (const other of rest) expect(other).toEqual(first);
  };
  await expectAgreement();
  expect(await metric("relay", "desyncs_total")).toBe(desyncs + 1);

  await inject(outlier);
  await expect.poll(() => metric("relay", "desyncs_total")).toBe(desyncs + 2);
  await expect.poll(() => outlier.resumeStates.length, { message: "resync" }).toBe(2);
  // Well past the resync and the relay's hand-back window: the slot stays with the AI.
  await host.waitForMatchTick((await host.tick()) + 250);
  expect(host.controls).toEqual([taken, returned, taken]);
  expect((await host.state())?.players.map((p) => p.aiControlled)).toEqual([false, false, true, false]);
  await expectAgreement();

  for (const c of clients) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});

test("2v2: players who never diverged drop the desync banner after the resync", async ({ browser }) => {
  const clients = await start2v2(browser);
  const [host, , outlier] = clients;
  // By visibility, not text content: a hidden banner keeps its last text.
  const banner = (c: Client) => c.page.getByText(/^Desync detected at tick/);
  await inject(outlier);
  await expect(banner(host)).toBeVisible();
  await expect.poll(() => outlier.resumeStates.length, { message: "resync" }).toBe(1);
  await expect.poll(() => host.controls.length, { message: "taken over and handed back" }).toBe(2);
  await expect(banner(outlier)).toBeHidden();

  // Everything above must pass; only the assertion below is the known bug.
  test.fail(
    true,
    "apps/client/src/net/online-session.ts:115 sets desyncTick on every client (the relay broadcasts `desync`), " +
      "but :159 clears it only after a restore, which only the outlier gets",
  );
  try {
    await expect(banner(host)).toBeHidden({ timeout: 10_000 });
  } finally {
    for (const c of clients) await c.close();
  }
});
