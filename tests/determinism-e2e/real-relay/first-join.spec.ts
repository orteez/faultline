/**
 * ADR-0037: a first join whose `welcome` is lost. To the relay that is a client that sends nothing after `hello`, so the
 * first `welcome` sent to the guest is withheld on the way; neither relay nor client is modified.
 */
import { type BrowserContext, expect, test } from "@playwright/test";
import { RELAY_WS_URL } from "./env.ts";
import { Client, launchLobby } from "./harness.ts";

interface Joins {
  /** `hello` messages the guest sent, one per socket. */
  hellos: { resume?: boolean }[];
  /** Slots of the `welcome`s the relay sent it, the withheld one first. */
  slots: number[];
}

/** Withholds the first `welcome` this context is sent, then drops both sides of that socket unless `keepOpen`. */
async function loseWelcome(context: BrowserContext, keepOpen: boolean): Promise<Joins> {
  const joins: Joins = { hellos: [], slots: [] };
  await context.routeWebSocket(
    (url) => url.href.startsWith(RELAY_WS_URL),
    (socket) => {
      const relay = socket.connectToServer();
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string; resume?: boolean };
          if (msg.type === "hello") joins.hellos.push(msg);
        }
        relay.send(message);
      });
      let lost = false;
      relay.onMessage((message) => {
        if (typeof message === "string") {
          const msg = JSON.parse(message) as { type: string; playerId: number };
          if (msg.type === "welcome") {
            joins.slots.push(msg.playerId);
            if (joins.slots.length === 1) {
              lost = true;
              if (!keepOpen) {
                void socket.close();
                void relay.close();
              }
              return;
            }
          }
        }
        if (!lost) socket.send(message);
      });
    },
  );
  return joins;
}

for (const reload of [false, true]) {
  const name = reload ? "a reload takes the seat again" : "the client retries and takes the seat again";
  test(`a lost first welcome: ${name}`, async ({ browser }) => {
    const host = await Client.open(browser, "host");
    const guest = await Client.open(browser, "guest");
    const joins = await loseWelcome(guest.context, reload);
    await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
    if (reload) {
      // At once: an attempt on a socket that stays open is given up after 5 s.
      await expect.poll(() => joins.slots.length, { message: "welcome withheld", intervals: [50] }).toBe(1);
      await guest.page.reload();
    }

    await Promise.all([host, guest].map((c) => c.waitForMatchTick(100)));
    expect(joins.slots).toEqual([1, 1]);
    expect(joins.hellos.map((h) => h.resume ?? false)).toEqual([false, false]);
    expect(await guest.slot()).toBe(1);
    expect(await guest.hashes(0, 100)).toEqual(await host.hashes(0, 100));
    for (const c of [host, guest]) {
      expect(c.errors).toEqual([]);
      await c.close();
    }
  });
}
