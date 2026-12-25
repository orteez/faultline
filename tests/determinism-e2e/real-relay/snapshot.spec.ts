/**
 * ADR-0034 §2: a client loads no state from the network. A real snapshot of the running match is put into the relay's
 * `resumeState` on its way to a returning client; neither relay nor client is modified.
 */
import { deserializeSimState } from "@faultline/sim";
import { type BrowserContext, expect, test } from "@playwright/test";
import { RELAY_WS_URL } from "./env.ts";
import { Client, type ClientHook, expectInControl, launchLobby, metric } from "./harness.ts";

interface Planted {
  tick: number;
  hash: number;
  data: string;
}

/** Adds `state` to every `resumeState` this context is sent, and records the refusals. */
async function plantState(context: BrowserContext, state: Planted) {
  const seen = { planted: 0, rejected: [] as { tick: number; hash: number }[] };
  await context.routeWebSocket(
    (url) => url.href.startsWith(RELAY_WS_URL),
    (socket) => {
      const relay = socket.connectToServer();
      relay.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string };
          if (msg.type === "resumeState") {
            seen.planted++;
            socket.send(JSON.stringify({ ...msg, ...state }));
            return;
          }
        }
        socket.send(message);
      });
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string; tick: number; hash: number };
          if (msg.type === "snapshotRejected") seen.rejected.push({ tick: msg.tick, hash: msg.hash });
        }
        relay.send(message);
      });
    },
  );
  return seen;
}

test("state in a resumeState is refused, even a valid snapshot, and the match is rebuilt instead", async ({
  browser,
}) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(200)));

  const matchUrl = guest.page.url();
  await guest.page.goto("about:blank");
  await host.page.waitForFunction(
    () => (window as unknown as { __faultline: ClientHook }).__faultline.sim.matchState?.players[1].aiControlled,
    undefined,
    { timeout: 30_000 },
  );
  const base64 = await host.page.evaluate(async () => {
    const { snapshot } = await (window as unknown as { __faultline: ClientHook }).__faultline.sim.captureState();
    return btoa(Array.from(snapshot, (b) => String.fromCharCode(b)).join(""));
  });
  const sim = deserializeSimState(Buffer.from(base64, "base64"));
  expect(sim.tick).toBeGreaterThan(200);
  const state = { tick: sim.tick, hash: sim.stateHash(), data: base64 };
  const socket = await plantState(guest.context, state);
  await guest.page.goto(matchUrl);

  await expect.poll(() => socket.rejected, { message: "refused" }).toEqual([{ tick: state.tick, hash: state.hash }]);
  expect(socket.planted).toBe(1);
  await expect
    .poll(async () => (await host.state())?.players[1].aiControlled, { message: "slot handed back" })
    .toBe(false);
  // Counted, not seen: the notice hides itself after a few seconds.
  await expect(host.page.getByText(/^Guest-[0-9A-F]{4} is back$/)).toHaveCount(1);
  await expectInControl(host, guest, 7, "after the refused state");
  // Checkpoints from before the planted tick exist only in a sim that ran every turn from 0.
  expect(await guest.hashes(0, state.tick)).toEqual(await host.hashes(0, state.tick));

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
