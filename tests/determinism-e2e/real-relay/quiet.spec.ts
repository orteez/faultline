/**
 * ADR-0038: the others see a line for a player whose link has gone silent, and the AI badge replaces it at takeover.
 * A page on a busy machine can stand still for longer than any state lasts, so each page records its own badges.
 */
import { expect, test } from "@playwright/test";
import { Client, expectInControl, launchLobby } from "./harness.ts";

interface Quiet {
  /** Every change of the per-slot badge list, oldest first. */
  badges: string[][];
  /** How long the last released hold lasted; 0 before. */
  heldMs: number;
  /** Keeps everything the page sends, with its sockets open; sends it after `releaseAfterMs`, if given. */
  hold: (releaseAfterMs?: number) => void;
}

function instrument(): void {
  let held: (() => void)[] | null = null;
  let since = 0;
  const quiet: Quiet = {
    badges: [],
    heldMs: 0,
    hold: (releaseAfterMs) => {
      held = [];
      since = performance.now();
      if (releaseAfterMs === undefined) return;
      // Timed by the page itself: the test runner and the other page may be slow, and the relay's limit will not wait.
      window.setTimeout(() => {
        const waiting = held ?? [];
        held = null;
        for (const send of waiting) send();
        quiet.heldMs = performance.now() - since;
      }, releaseAfterMs);
    },
  };
  (window as unknown as { __quiet: Quiet }).__quiet = quiet;
  window.WebSocket = class extends WebSocket {
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (held) held.push(() => super.send(data));
      else super.send(data);
    }
  };
  let last = "[]";
  new MutationObserver(() => {
    const list = document.getElementById("network-slot-badges");
    if (!list) return;
    const texts = Array.from(list.children, (badge) => badge.textContent ?? "");
    if (JSON.stringify(texts) === last) return;
    last = JSON.stringify(texts);
    quiet.badges.push(texts);
  }).observe(document, { subtree: true, childList: true, characterData: true });
}

const LINE = /^Alex lost connection — (AI takes over in [1-7] s|AI is taking over)$/;
const AI_BADGE = "AI commanding Alex";
/** The relay sends notices from 3 s of silence and gives the slot to the AI after 10 s. */
const SHORT_HOLD_MS = 6000;

const badges = (client: Client) => client.page.evaluate(() => (window as unknown as { __quiet: Quiet }).__quiet.badges);

/** Waits until the page has recorded, from entry `from` on, a badge list that holds `text`. */
async function waitForBadge(client: Client, text: RegExp, from = 0): Promise<void> {
  await client.page.waitForFunction(
    ([source, start]) =>
      (window as unknown as { __quiet: Quiet }).__quiet.badges
        .slice(start)
        .some((list) => list.some((badge) => new RegExp(source).test(badge))),
    [text.source, from] as const,
    { timeout: 90_000 },
  );
}

test("a silent player gets a line, then the AI badge", async ({ browser }, info) => {
  const host = await Client.open(browser, "host", { initScript: instrument });
  const guest = await Client.open(browser, "guest", { initScript: instrument });
  await host.modal.locator("#multiplayer-name").fill("Robin");
  await guest.modal.locator("#multiplayer-name").fill("Alex");
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(200)));
  // A page that stands still while it loads is silent too: start from an empty list.
  const listEmptied = () =>
    host.page.waitForFunction(
      () => !(window as unknown as { __quiet: Quiet }).__quiet.badges.at(-1)?.length,
      undefined,
      { timeout: 90_000 },
    );
  await listEmptied();
  const start = (await badges(host)).length;

  await guest.page.evaluate((ms) => (window as unknown as { __quiet: Quiet }).__quiet.hold(ms), SHORT_HOLD_MS);
  await waitForBadge(host, LINE, start);
  const released = await guest.page.waitForFunction(
    () => (window as unknown as { __quiet: Quiet }).__quiet.heldMs,
    undefined,
    { timeout: 90_000 },
  );
  const heldMs = Math.round((await released.jsonValue()) as number);
  info.annotations.push({ type: "quiet", description: `held for ${heldMs} ms` });
  const late = `the guest was held for ${heldMs} ms; past the relay's 10 s limit, this machine was too slow for the test`;
  const takeovers = () => host.controls.filter((c) => c.ai);
  await listEmptied();
  expect(takeovers(), late).toEqual([]);
  // Both pages agree on checkpoints played after the release, and the guest's orders still count.
  await expectInControl(host, guest, 7, "after the release");
  expect(takeovers(), late).toEqual([]);
  expect((await badges(host)).flat(), late).not.toContain(AI_BADGE);
  expect((await badges(host)).at(-1), "the line is gone").toEqual([]);
  // The host may go silent too on a busy machine, and then the guest rightly shows a line for it.
  expect(
    (await badges(guest)).flat().filter((b) => b.startsWith("Alex")),
    "no line for one's own slot",
  ).toEqual([]);
  expect(guest.links, "the socket stayed open").toHaveLength(1);

  const mark = (await badges(host)).length;
  await guest.page.evaluate(() => (window as unknown as { __quiet: Quiet }).__quiet.hold());
  await waitForBadge(host, new RegExp(`^${AI_BADGE}$`), mark);
  const seen = (await badges(host)).slice(mark);
  const takeover = seen.findIndex((list) => list.includes(AI_BADGE));
  expect(
    seen.slice(0, takeover).some((list) => list.some((b) => LINE.test(b))),
    `the line came before the AI badge; recorded ${JSON.stringify(seen)}`,
  ).toBe(true);
  // From the takeover on, the badge is in the line's place.
  expect(seen.slice(takeover)).toEqual(seen.slice(takeover).map(() => [AI_BADGE]));
  expect(takeovers().map((c) => c.slot)).toEqual([1]);

  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});
