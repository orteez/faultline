/**
 * ADR-0030 §5–§6. Each test stops or signals a real api or relay, so it runs a pair of its own. Matches end by both
 * players leaving, which the relay turns into `abandoned` after 30 s.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { verifyReplay } from "@faultline/devkit";
import { decodeReplay, type MatchDescriptor } from "@faultline/protocol";
import { type Browser, expect, test } from "@playwright/test";
import { Client, launchLobby, loggedResults, metric, storedReplay, storedResult } from "./harness.ts";
import { type Backend, OwnStack } from "./services.ts";

let stack: OwnStack;
test.beforeEach(() => {
  stack = new OwnStack();
});
test.afterEach(() => stack.stop());

/** A running 1v1 on the test's own pair, with one player command in its turns. */
async function startMatch(browser: Browser) {
  const clients = [
    await Client.open(browser, "host", { backend: stack.at }),
    await Client.open(browser, "guest", { backend: stack.at }),
  ];
  const { matchId, descriptor } = await launchLobby(clients, "1v1", ["terra", "vex"]);
  await Promise.all(clients.map((c) => c.waitForMatchTick(120)));
  const [host, guest] = clients;
  const cell = await host.terraformByHub(7);
  await guest.waitForHeight(cell, await host.heightAt(cell));
  return { matchId, descriptor, host, guest };
}

async function leave(clients: Client[]): Promise<void> {
  for (const c of clients) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
}

/** The result and replay are in the api's store, once, and the replay re-simulates. */
async function expectStoredOnce(matchId: string, descriptor: MatchDescriptor, at: Backend): Promise<void> {
  const result = await storedResult(matchId, at);
  expect(loggedResults(matchId, at)).toHaveLength(1);
  expect(result).toMatchObject({ reason: "abandoned", winnerTeam: -1, started: true });
  const replay = decodeReplay(gunzipSync(await storedReplay(matchId, 30_000, at)));
  expect(replay.descriptor).toEqual(descriptor);
  expect(replay.endTick).toBe(result.tick);
  // Without an agreed result, the api's hash is that of the last judged checkpoint.
  expect(replay.checkpoints.at(-1)?.hash).toBe(result.hash);
  expect(replay.turns.length).toBeGreaterThan(0);
  expect(verifyReplay(replay)).toMatchObject({ ok: true });
}

test("the api is down at match end: the relay keeps the match and delivers it once", async ({ browser }) => {
  const api = await stack.start("api");
  const relay = await stack.start("relay");
  const { matchId, descriptor, host, guest } = await startMatch(browser);
  await api.kill();
  await leave([host, guest]);

  await expect
    .poll(() => metric("relay", "upload_failures_total", stack.at), { message: "failed upload", timeout: 60_000 })
    .toBeGreaterThan(0);
  expect(await metric("relay", "spool_depth", stack.at)).toBe(1);
  expect(loggedResults(matchId, stack.at)).toEqual([]);

  await stack.start("api");
  await expect
    .poll(() => metric("relay", "spool_depth", stack.at), { message: "spool emptied", timeout: 90_000 })
    .toBe(0);
  await expectStoredOnce(matchId, descriptor, stack.at);
  expect(relay.output.match(/msg="match delivered"/g)).toHaveLength(1);
  expect(readdirSync(stack.at.spoolDir).filter((f) => f.endsWith(".json"))).toEqual([]);
  expect(existsSync(join(stack.at.spoolDir, "dead"))).toBe(false);
});

test("SIGTERM during a match: not ready, the match goes on, its replay is stored and the relay exits 0", async ({
  browser,
}) => {
  await stack.start("api");
  const relay = await stack.start("relay");
  const { matchId, descriptor, host, guest } = await startMatch(browser);
  const readyz = () => fetch(`${stack.at.relayUrl}/readyz`).then((r) => r.status);
  let exit: number | NodeJS.Signals | undefined;
  void relay.exited.then((code) => {
    exit = code;
  });
  expect(await readyz()).toBe(200);
  relay.signal("SIGTERM");
  await expect.poll(readyz, { message: "not ready" }).toBe(503);

  // The drain leaves the running match alone: turns keep coming and commands still go through.
  await Promise.all([host, guest].map(async (c) => c.waitForMatchTick((await c.tick()) + 100)));
  const cell = await guest.terraformByHub(10);
  await host.waitForHeight(cell, await guest.heightAt(cell));
  expect(exit, relay.output).toBeUndefined();

  await leave([host, guest]);
  await expect.poll(() => exit, { message: "relay exit", timeout: 60_000 }).toBe(0);
  await expectStoredOnce(matchId, descriptor, stack.at);
});
