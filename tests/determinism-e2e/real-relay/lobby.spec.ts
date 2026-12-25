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

test("players see each other's chosen name, in the lobby and in the match", async ({ browser }, testInfo) => {
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
  await host.modal.getByLabel("Your name").fill("Ada Lovelace");
  await guest.modal.getByLabel("Your name").fill("Grace <b>Hopper</b>");
  const guests: unknown[] = [];
  host.page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/v1/guests")) guests.push(req.postDataJSON());
  });
  // The last thing seen before the host launches is the full lobby.
  let lobbyShot: Promise<unknown> | null = null;
  await host.page.route("**/v1/matches/*/ready", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
    lobbyShot ??= (async () => {
      await expect(host.modal.getByTitle("Grace <b>Hopper</b>")).toBeVisible();
      await expect(host.modal.getByTitle("Ada Lovelace")).toBeVisible();
      await expect(host.modal.getByLabel("Your name")).toBeDisabled();
      await host.modal.screenshot({ path: testInfo.outputPath("lobby.png") });
    })();
  });
  await launchLobby([host, guest], "1v1", ["terra", "mara"]);
  await lobbyShot;
  expect(guests, "one guest, however long the name took to type").toEqual([{ displayName: "Ada Lovelace" }]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(20)));
  for (const c of [host, guest]) expect(c.page.url()).not.toMatch(/Ada|Grace/);

  const ping = (c: Client) =>
    c.page.locator("#network-hud-strip").getByRole("button", { name: "Attack", exact: true }).click();
  await ping(guest);
  await expect(host.page.locator("#network-hud-strip")).toContainText("Grace <b>Hopper</b>: Attack");

  // The names are kept with the match, so a reload still has them.
  await guest.page.reload();
  await guest.waitForHook();
  await ping(host);
  await expect(guest.page.locator("#network-hud-strip")).toContainText("Ada Lovelace: Attack");

  await guest.close();
  const badge = host.page.getByText("AI commanding Grace <b>Hopper</b>");
  await expect(badge).toBeVisible({ timeout: 60_000 });
  await host.page.screenshot({ path: testInfo.outputPath("match-notice.png") });
  expect(host.errors).toEqual([]);
  await host.close();
});

test("an invite link waits for a name before it joins", async ({ browser }, testInfo) => {
  const host = await Client.open(browser, "host");
  await host.modal.getByRole("button", { name: "Create Private Match" }).click();
  const code = host.modal.locator("code");
  await expect(code).toHaveText(/^[A-Z0-9]{6}$/);
  const joinCode = (await code.textContent()) as string;

  const guest = await Client.open(browser, "guest", { invite: joinCode });
  const name = guest.modal.getByLabel("Your name");
  const invited = async () => {
    await expect(guest.modal.getByText(`You're invited to lobby ${joinCode}.`)).toBeVisible();
    await expect(guest.modal.getByPlaceholder("Enter join code")).toHaveValue(joinCode);
    await expect(name).toBeEnabled();
    await expect(name).toBeFocused();
  };
  await invited();
  await guest.page.screenshot({ path: testInfo.outputPath("invited.png") });
  // Nothing was taken up yet, and a reload asks again.
  await guest.page.reload();
  await guest.waitForHook();
  await invited();
  await expect(host.modal.getByText("Waiting for players (1/2)")).toBeVisible();

  // Typed key by key, past the game's hotkeys.
  await name.pressSequentially("Grace Hopper");
  await name.press("Enter");
  await expect(host.modal.getByTitle("Grace Hopper")).toBeVisible();
  await expect(name).toBeDisabled();

  // The seat is this tab's: a reload comes straight back, also with the name forgotten.
  await guest.page.evaluate(() => localStorage.removeItem("faultline.playerName"));
  await guest.page.reload();
  await guest.waitForHook();
  await expect(guest.modal.getByTitle("Grace Hopper")).toBeVisible();
  await expect(host.modal.getByText("2 · Team")).toContainText("Grace Hopper");
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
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
  // It rebuilds from tick 0 to the delayed position, however far the players are (ADR-0034).
  await expect.poll(() => spectator.resumeStates.length, { timeout: 90_000 }).toBeGreaterThan(0);
  expect(spectator.resumeStates[0]).toMatchObject({ tick: 0, data: null });
  expect(await spectator.hashes(0, END_TICK - 600)).toEqual(await host.hashes(0, END_TICK - 600));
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
