import { expect, test } from "@playwright/test";
import { Client, type ClientHook, launchLobby, metric, TICK_MS } from "./harness.ts";

test("F5 resumes the slot: before a snapshot, after an AI takeover and from a snapshot", async ({ browser }, info) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(200)));

  /** Waits until the guest is level with the host again, and compares every checkpoint and a fresh command. */
  const expectControl = async (label: string, startedAt: number, offset: number) => {
    const liveTick = await host.tick();
    await guest.waitForMatchTick(liveTick);
    info.annotations.push({ type: "resume", description: `${label}: ${Date.now() - startedAt} ms` });
    const to = Math.ceil((liveTick + 50) / 50) * 50;
    // A page restored from a snapshot has no hashes from before it.
    const from = to - 100;
    expect(await guest.hashes(from, to), label).toEqual(await host.hashes(from, to));
    const cell = await guest.terraformByHub(offset);
    await host.waitForHeight(cell, await guest.heightAt(cell));
  };

  // 1. F5 before the first snapshot: the client rebuilds tick 0 from the descriptor.
  let startedAt = Date.now();
  await guest.page.reload();
  await expectControl("reload at tick 200", startedAt, 7);
  expect(guest.resumeStates.at(-1)?.data).toBeNull();
  expect(guest.page.url()).not.toMatch(/token|ticket/i);

  // 2. Away longer than the relay's 10 s silence timeout: the AI takes the slot, and returns it.
  const matchUrl = guest.page.url();
  await guest.page.goto("about:blank");
  await host.page.waitForFunction(
    () => (window as unknown as { __faultline: ClientHook }).__faultline.sim.matchState?.players[1].aiControlled,
    undefined,
    { timeout: 30_000 },
  );
  startedAt = Date.now();
  await guest.page.goto(matchUrl);
  await expect
    .poll(async () => (await host.state())?.players[1].aiControlled, { message: "slot handed back" })
    .toBe(false);
  await expectControl("return after AI takeover", startedAt, 10);

  // 3. F5 after the 1200-tick checkpoint: resumes from a verified snapshot.
  await host.waitForMatchTick(1300);
  await guest.waitForMatchTick(1300, 60_000 + 1300 * TICK_MS);
  startedAt = Date.now();
  await guest.page.reload();
  await expectControl("reload after a snapshot", startedAt, 13);
  expect(guest.resumeStates.at(-1)?.tick).toBe(1200);
  expect(guest.resumeStates.at(-1)?.data).not.toBeNull();

  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
