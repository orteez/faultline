/**
 * Online co-op against bots (ADR-0032): the relay names one player as the bot host; when that player leaves, another
 * takes over and the match stays in step.
 */

import { gunzipSync } from "node:zlib";
import { verifyReplay } from "@faultline/devkit";
import { decodeReplay } from "@faultline/protocol";
import { expect, test } from "@playwright/test";
import { Client, launchLobby, metric, storedReplay, TICK_MS } from "./harness.ts";

/**
 * The host is killed while both bots are still building, so a fresh bot for either slot has orders to give. A settled
 * easy bot (at its population cap, army already under way) may rightly stay silent for minutes: around tick 2000 both do.
 */
const KILL_TICK = 400;
/** The two clients stay compared up to here at least. */
const LAST_TICK = 2000;
const BOT_SLOTS = [2, 3];

test("2 humans and 2 bots: the bot host is killed, the other player takes over", async ({ browser }) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  const { matchId, descriptor } = await launchLobby([host, guest], "coop", ["kade", "rook"], ["easy", "easy"]);
  expect(descriptor.slots.map((s) => [s.controller, s.team])).toEqual([
    ["human", 0],
    ["human", 0],
    ["bot", 1],
    ["bot", 1],
  ]);

  await Promise.all([host, guest].map((c) => c.waitForMatchTick(KILL_TICK)));
  // Slot 0 hosts both bots, and they are playing.
  expect(host.botHosts.map((m) => [m.type, m.slot])).toEqual(BOT_SLOTS.map((s) => ["botHost", s]));
  expect(guest.botHosts).toEqual([]);
  for (const slot of BOT_SLOTS) expect(guest.commands.some((c) => c.player === slot)).toBe(true);

  const matchUrl = host.page.url();
  await host.page.goto("about:blank");
  await expect
    .poll(() => guest.botHosts.map((m) => [m.type, m.slot]), { message: "guest takes over" })
    .toEqual(BOT_SLOTS.map((s) => ["botHost", s]));
  const takeover = await guest.tick();
  await expect
    .poll(() => BOT_SLOTS.filter((slot) => guest.commands.some((c) => c.player === slot && c.tick > takeover + 20)), {
      message: "the new host's bots play",
      timeout: 60_000,
    })
    .toEqual(BOT_SLOTS);

  // The killed host comes back: it does not take the bots with it, and both compute the same match.
  await host.page.goto(matchUrl);
  await host.waitForMatchTick(takeover + 100, 90_000 + takeover * TICK_MS);
  await expect.poll(async () => (await guest.state())?.players[0].aiControlled).toBe(false);
  const liveTick = await guest.tick();
  await host.waitForMatchTick(liveTick);
  const to = Math.max(LAST_TICK, Math.ceil((liveTick + 300) / 50) * 50);
  expect(await host.hashes(to - 200, to)).toEqual(await guest.hashes(to - 200, to));
  expect(host.botHosts.length).toBe(BOT_SLOTS.length);
  expect(await metric("relay", "desyncs_total")).toBe(desyncs);

  // With no human left the relay abandons the match; its replay re-simulates, bot commands included.
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
  const replay = decodeReplay(gunzipSync(await storedReplay(matchId, 90_000)));
  expect(replay.endTick).toBeGreaterThanOrEqual(to);
  for (const slot of BOT_SLOTS) {
    expect(replay.turns.some((t) => t.tick > takeover + 20 && t.commands.some((c) => c.player === slot))).toBe(true);
  }
  expect(verifyReplay(replay)).toMatchObject({ ok: true });
});
