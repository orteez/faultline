/**
 * A full match to elimination: the arena's `rush` bot plays slot 0 through the host's browser while slot 1 does
 * nothing. The bot reads the host's own simulation, so its commands stay valid however the relay schedules them.
 */

import { gunzipSync } from "node:zlib";
import { BotView, getBot } from "@faultline/arena/bots";
import { verifyReplay } from "@faultline/devkit";
import { Rng } from "@faultline/fixed";
import { decodeReplay } from "@faultline/protocol";
import { deserializeSimState } from "@faultline/sim";
import { expect, test } from "@playwright/test";
import { Client, type ClientHook, launchLobby, storedReplay, storedResult } from "./harness.ts";

test("match end stores a result and a replay that re-simulates", async ({ browser }) => {
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  const { matchId, descriptor } = await launchLobby([host, guest], "1v1", ["kade", "mara"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(20)));

  const rush = getBot("rush");
  const ctx = { rng: new Rng(1), params: {}, mem: {} };
  const deadline = Date.now() + 240_000;
  while (!(await host.state())?.outcome) {
    expect(Date.now(), "the match should end within 4 minutes").toBeLessThan(deadline);
    const snapshot = await host.page.evaluate(async () => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      return Array.from((await fl.sim.captureState()).snapshot);
    });
    const commands = rush(new BotView(deserializeSimState(new Uint8Array(snapshot)), 0), ctx);
    if (commands.length > 0) await host.send(commands);
    await host.page.waitForTimeout(500);
  }

  for (const c of [host, guest]) {
    await expect(c.page.getByText("Match over — team 1 wins.")).toBeVisible();
  }
  const outcome = (await host.state())?.outcome;
  expect((await guest.state())?.outcome).toEqual(outcome);
  expect(outcome).toMatchObject({ winnerTeam: 0, reason: "elimination" });

  const result = await storedResult(matchId);
  expect(result).toMatchObject({
    reason: "result",
    winReason: "elimination",
    winnerTeam: 0,
    // The reported tick counts the step that decided the match.
    tick: (outcome?.tick ?? 0) + 1,
    started: true,
  });

  const replay = decodeReplay(gunzipSync(await storedReplay(matchId)));
  expect(replay.descriptor).toEqual(descriptor);
  expect(replay.endTick).toBe(result.tick);
  expect(replay.finalHash).toBe(result.hash);
  expect(replay.turns.length).toBeGreaterThan(0);
  expect(verifyReplay(replay)).toMatchObject({ ok: true, finalHash: result.hash });
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
