/**
 * Each match puts two browsers on the real relay, with the arena's `rush` bot playing each human's slot from that
 * browser's own simulation. Half the matches are 1v1; half are co-op with two hosted bots on the other team.
 * A match passes when both browsers compute the same hash at every checkpoint and neither reports an error.
 */
import { BotView, getBot } from "@faultline/arena/bots";
import { Rng } from "@faultline/fixed";
import { deserializeSimState } from "@faultline/sim";
import { type Browser, chromium, expect, firefox, test, webkit } from "@playwright/test";
import { Client, type ClientHook, HASH_INTERVAL, launchLobby, metric } from "../real-relay/harness.ts";

const MATCHES = Number(process.env.GATE_MATCHES || 100);
const END_TICK = Number(process.env.GATE_TICKS || 2400);

const ENGINES = { chromium, firefox, webkit };
type Engine = keyof typeof ENGINES;
/** Host first. Three of the six pairings mix engines, and each mixed one swaps who hosts every other round. */
const PAIRS: [Engine, Engine][] = [
  ["chromium", "firefox"],
  ["chromium", "chromium"],
  ["firefox", "webkit"],
  ["firefox", "firefox"],
  ["webkit", "chromium"],
  ["webkit", "webkit"],
];
const LEADERS = ["terra", "kade", "mara", "rook", "sylva", "vex"];

/** Plays this client's slot until the match reaches `END_TICK` or is decided. */
async function play(client: Client, seed: number): Promise<void> {
  const rush = getBot("rush");
  const ctx = { rng: new Rng(seed), params: {}, mem: {} };
  const slot = await client.slot();
  const deadline = Date.now() + 90_000 + END_TICK * 100;
  let state = await client.state();
  while (!state?.outcome && (state?.tick ?? 0) < END_TICK) {
    expect(Date.now(), `${client.label}: stuck at tick ${state?.tick}`).toBeLessThan(deadline);
    const snapshot = await client.page.evaluate(async () => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      return Array.from((await fl.sim.captureState()).snapshot);
    });
    const commands = rush(new BotView(deserializeSimState(new Uint8Array(snapshot)), slot), ctx);
    if (commands.length > 0) await client.send(commands);
    await client.page.waitForTimeout(1000);
    state = await client.state();
  }
}

for (let i = 0; i < MATCHES; i++) {
  const [a, b] = PAIRS[i % PAIRS.length];
  const mixed = a !== b;
  const [hostEngine, guestEngine] = mixed && Math.floor(i / PAIRS.length) % 2 === 1 ? [b, a] : [a, b];
  const mode = Math.floor(i / 2) % 2 === 0 ? "1v1" : "coop";

  test(`match ${i + 1}: ${hostEngine} hosts ${guestEngine}, ${mode}`, async () => {
    const browsers: Browser[] = [];
    try {
      for (const engine of [hostEngine, guestEngine]) browsers.push(await ENGINES[engine].launch());
      const host = await Client.open(browsers[0], "host", { disasters: "chaos" });
      const guest = await Client.open(browsers[1], "guest");
      const clients = [host, guest];
      const leaders = [LEADERS[i % 6], LEADERS[(i + 1 + Math.floor(i / 6)) % 6]];
      await launchLobby(clients, mode, leaders, mode === "coop" ? ["normal", "hard"] : []);
      await Promise.all(clients.map((c) => c.waitForMatchTick(20)));
      await Promise.all(clients.map((c, n) => play(c, i * 2 + n + 1)));

      const reached = Math.min(END_TICK, ...(await Promise.all(clients.map((c) => c.tick()))));
      const last = Math.floor(reached / HASH_INTERVAL) * HASH_INTERVAL;
      const [hostHashes, guestHashes] = await Promise.all(clients.map((c) => c.hashes(0, last)));
      expect(guestHashes).toEqual(hostHashes);
      expect([...host.errors, ...guest.errors]).toEqual([]);
      for (const c of clients) {
        await expect(c.page.getByText("Match ended — the games went out of sync (no contest).")).toBeHidden();
        expect(c.resumeStates, `${c.label} was resynced`).toEqual([]);
      }
      // Relay-wide, so another match's desync also fails this one; the hashes above say which match it was.
      expect(await metric("relay", "desyncs_total")).toBe(0);
      expect(await metric("relay", "hashes_rejected_total")).toBe(0);
      const commands = host.commands.length;
      process.stdout.write(
        `GATE ${i + 1} ${hostEngine}/${guestEngine} ${mode} ticks=${last} hashes=${hostHashes.length} commands=${commands}\n`,
      );
    } finally {
      for (const browser of browsers) await browser.close();
    }
  });
}
