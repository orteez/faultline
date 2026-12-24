/**
 * ADR-0029 §4. One byte of a snapshot is flipped between the real relay and a returning client's socket; neither relay
 * nor client is modified.
 */
import { deserializeSimState } from "@faultline/sim";
import { type BrowserContext, expect, test } from "@playwright/test";
import { RELAY_WS_URL } from "./env.ts";
import { Client, type ClientHook, expectInControl, launchLobby, metric } from "./harness.ts";

/** Changes the height of one terrain cell inside an `FLS1` snapshot. */
function flipTerrainByte(base64: string): string {
  const snapshot = Buffer.from(base64, "base64");
  const { heights } = deserializeSimState(snapshot).world;
  const at = snapshot.indexOf(Buffer.from(heights));
  expect(at, "terrain in the snapshot").toBeGreaterThan(0);
  snapshot[at + (heights.length >> 1)] ^= 1;
  return snapshot.toString("base64");
}

/** Corrupts the first snapshot this context is sent, and records what passes in both directions. */
async function corruptFirstSnapshot(context: BrowserContext) {
  const sent: { tick: number; snapshot: boolean }[] = [];
  const rejected: number[] = [];
  await context.routeWebSocket(
    (url) => url.href.startsWith(RELAY_WS_URL),
    (socket) => {
      const relay = socket.connectToServer();
      relay.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string; tick: number; data: string | null };
          if (msg.type === "resumeState") {
            sent.push({ tick: msg.tick, snapshot: msg.data !== null });
            if (sent.length === 1 && msg.data !== null) {
              socket.send(JSON.stringify({ ...msg, data: flipTerrainByte(msg.data) }));
              return;
            }
          }
        }
        socket.send(message);
      });
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string; tick: number };
          if (msg.type === "snapshotRejected") rejected.push(msg.tick);
        }
        relay.send(message);
      });
    },
  );
  return { sent, rejected };
}

test("a snapshot with a flipped byte is refused, and the resume succeeds from tick 0", async ({ browser }) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  // Past the first snapshot (tick 1200). With no older one, the relay falls back to tick 0.
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(1300)));

  const matchUrl = guest.page.url();
  await guest.page.goto("about:blank");
  await host.page.waitForFunction(
    () => (window as unknown as { __faultline: ClientHook }).__faultline.sim.matchState?.players[1].aiControlled,
    undefined,
    { timeout: 30_000 },
  );
  const socket = await corruptFirstSnapshot(guest.context);
  await guest.page.goto(matchUrl);

  await expect.poll(() => socket.rejected, { message: "snapshotRejected" }).toEqual([1200]);
  await expect
    .poll(() => socket.sent, { message: "resent from an older state" })
    .toEqual([
      { tick: 1200, snapshot: true },
      { tick: 0, snapshot: false },
    ]);
  await expect
    .poll(async () => (await host.state())?.players[1].aiControlled, { message: "slot handed back" })
    .toBe(false);
  await expectInControl(host, guest, 7, "after the refused snapshot");

  expect(host.controls).toEqual([
    { slot: 1, ai: true },
    { slot: 1, ai: false },
  ]);
  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
