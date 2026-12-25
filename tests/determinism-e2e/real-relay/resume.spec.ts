/** ADR-0034: every resume rebuilds tick 0 from the descriptor and runs the relay's turns. */
import { expect, test } from "@playwright/test";
import { Client, type ClientHook, expectInControl, expectWorldShown, launchLobby, metric, TICK_MS } from "./harness.ts";

/** Lets the test drop the page's relay socket without leaving the page. */
function recordSockets(): void {
  const sockets: WebSocket[] = [];
  (window as unknown as { __sockets: WebSocket[] }).__sockets = sockets;
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  };
}

/** Far enough that a rebuild runs many catch-up slices, and every checkpoint of it is compared. */
const LONG_TICK = 2000;

test("a rejoin rebuilds from tick 0: after F5, an AI takeover, a dropped socket and a long match", async ({
  browser,
}, info) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest", { initScript: recordSockets });
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(200)));

  const expectControl = async (label: string, startedAt: number, offset: number) => {
    await expect
      .poll(async () => (await host.state())?.players[1].aiControlled, { message: `${label}: handed back` })
      .toBe(false);
    await guest.waitForMatchTick(await host.tick());
    info.annotations.push({ type: "resume", description: `${label}: ${Date.now() - startedAt} ms` });
    await expectWorldShown(host, guest, label);
    await expectInControl(host, guest, offset, label);
    expect(
      guest.resumeStates.map((s) => [s.tick, s.data]),
      label,
    ).toEqual(guest.resumeStates.map(() => [0, null]));
  };
  /** Away longer than the relay's 10 s silence timeout: the AI takes the slot, and returns it. */
  const leaveAndReturn = async (label: string, offset: number) => {
    const matchUrl = guest.page.url();
    await guest.page.goto("about:blank");
    await host.page.waitForFunction(
      () => (window as unknown as { __faultline: ClientHook }).__faultline.sim.matchState?.players[1].aiControlled,
      undefined,
      { timeout: 30_000 },
    );
    const startedAt = Date.now();
    await guest.page.goto(matchUrl);
    await expectControl(label, startedAt, offset);
  };

  let startedAt = Date.now();
  await guest.page.reload();
  await expectControl("reload at tick 200", startedAt, 7);
  expect(guest.page.url()).not.toMatch(/token|ticket/i);

  await leaveAndReturn("return after AI takeover", 10);

  // The socket drops and the page stays: the running sim is replaced by a rebuild.
  const before = guest.resumeStates.length;
  startedAt = Date.now();
  await guest.page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.at(-1)?.close());
  await expect.poll(() => guest.resumeStates.length, { message: "resumed in the page" }).toBe(before + 1);
  await expectControl("dropped socket", startedAt, 13);

  await host.waitForMatchTick(LONG_TICK);
  await guest.waitForMatchTick(LONG_TICK, 60_000 + LONG_TICK * TICK_MS);
  await leaveAndReturn(`return at tick ${LONG_TICK}`, 16);
  // The rebuilt page holds every checkpoint since tick 0, not only the recent ones.
  expect(await guest.hashes(0, LONG_TICK)).toEqual(await host.hashes(0, LONG_TICK));

  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
