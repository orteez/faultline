import { PROTOCOL_VERSION } from "@faultline/protocol";
import { expect, test } from "@playwright/test";
import { CLIENT_URL, RELAY_WS_URL } from "./env.ts";
import { Client, type ClientHook, launchLobby, metric } from "./harness.ts";

/** Past 1,200 ticks: chaos mode starts its first disaster between ticks 1200 and 1600. */
const END_TICK = 1700;

test("the relay admits nobody without a signed ticket", async ({ page }) => {
  // A loopback origin: browsers may refuse a local socket to a page without one.
  await page.goto(CLIENT_URL);
  const reply = await page.evaluate(
    ({ url, protocol }) =>
      new Promise<{ type: string; reason?: string }>((resolve, reject) => {
        const ws = new WebSocket(`${url}?match=m_unsigned`);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: protocol,
              simVersion: 1,
              contentVersion: 1,
              matchId: "m_unsigned",
              token: "forged.ticket",
              clientBuild: "e2e",
            }),
          );
        ws.onmessage = (ev) => resolve(JSON.parse(String(ev.data)));
        ws.onerror = () => reject(new Error("socket error"));
      }),
    { url: RELAY_WS_URL, protocol: PROTOCOL_VERSION },
  );
  expect(reply).toMatchObject({ type: "reject", reason: "bad_token" });
});

test("lobby with different leaders and chaos disasters: equal hashes, and a spectator agrees", async ({ browser }) => {
  const desyncs = await metric("relay", "desyncs_total");
  const rejected = await metric("relay", "hashes_rejected_total");
  const host = await Client.open(browser, "host", { leader: "terra", disasters: "chaos" });
  const guest = await Client.open(browser, "guest", { leader: "terra", disasters: "off" });
  const { matchId, descriptor } = await launchLobby([host, guest], "1v1", ["kade", "mara"]);
  expect(descriptor.rules.disasters).toBe("chaos");
  expect(descriptor.slots.map((s) => s.leader)).toEqual(["kade", "mara"]);

  const players = [host, guest];
  await Promise.all(players.map((c) => c.waitForMatchTick(20)));
  expect(await Promise.all(players.map((c) => c.slot()))).toEqual([0, 1]);
  for (const c of players) {
    expect((await c.state())?.players.map((p) => p.leader)).toEqual(["kade", "mara"]);
    // Tickets travel in sessionStorage, never in the URL (ADR-0028 §4).
    expect(c.page.url()).not.toMatch(/token|ticket/i);
  }

  // One command from each side, each seen by the other.
  const cellA = await host.terraformByHub(8);
  await guest.waitForHeight(cellA, await host.heightAt(cellA));
  const cellB = await guest.terraformByHub(8);
  await host.waitForHeight(cellB, await guest.heightAt(cellB));

  const disaster = players.map((c) =>
    c.page.waitForFunction(
      () => (window as unknown as { __faultline?: ClientHook }).__faultline?.sim.matchState?.activeDisaster,
      undefined,
      { timeout: 180_000 },
    ),
  );
  const [a, b] = await Promise.all(players.map((c) => c.hashes(0, END_TICK)));
  await Promise.all(disaster);
  expect(a.length).toBe(END_TICK / 50 + 1);
  expect(b).toEqual(a);

  // The spectator is 600 ticks behind the players.
  const spectator = await Client.open(browser, "spectator");
  await spectator.modal.getByPlaceholder("Match ID").fill(matchId);
  await spectator.modal.getByRole("button", { name: "Spectate Match" }).click();
  await spectator.page.waitForURL(/spectate=1/);
  // It starts at tick 0, or at the verified snapshot of tick 1200 if the players are far enough ahead by now.
  await expect.poll(() => spectator.resumeStates.length, { timeout: 90_000 }).toBeGreaterThan(0);
  const start = spectator.resumeStates[0].tick;
  const [from, to] = [start === 0 ? 0 : start + 50, start + 400];
  expect(await spectator.hashes(from, to)).toEqual(await host.hashes(from, to));
  await expect(spectator.page.locator("#replay-bar")).toContainText("SPECTATOR");
  await expect(spectator.page.locator("#hud-command-card")).toBeHidden();
  expect(spectator.page.url()).not.toMatch(/token|ticket/i);

  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  expect(await metric("relay", "hashes_rejected_total")).toBe(rejected);
  for (const c of [...players, spectator]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
