/**
 * ADR-0034: a page that was reloaded rebuilds tick 0 from the descriptor and runs the relay's turns. ADR-0036: a page
 * whose socket dropped keeps its sim and receives only the turns it missed.
 */
import { expect, test } from "@playwright/test";
import {
  Client,
  type ClientHook,
  expectInControl,
  expectWorldShown,
  type Link,
  launchLobby,
  metric,
  TICK_MS,
} from "./harness.ts";

interface Net {
  sockets: WebSocket[];
  /** New sockets fail until then. */
  blockedUntil: number;
  /** New sockets on this kind of path fail: `/ws`, or a path of `/ws/<n>`. */
  refused: "ws" | "new" | null;
  /** Rebuilds posted to the sim worker. */
  rebuilds: number;
  /** While `rebuilds` equals this, every HASH sent is wrong. */
  corrupt: number | null;
}

/** Lets the test drop the page's relay socket, keep it down, spoil its hashes and count rebuilds. */
function instrument(): void {
  const net: Net = { sockets: [], blockedUntil: 0, refused: null, rebuilds: 0, corrupt: null };
  (window as unknown as { __net: Net }).__net = net;
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      // Without `match` the relay refuses the socket, so the handshake fails. The path stays the same, as on a dead
      // network: Firefox holds a path back after failures on it (ADR-0039).
      const target = new URL(url);
      const kind = /\/ws\/\d+$/.test(target.pathname) ? "new" : "ws";
      if (Date.now() < net.blockedUntil || net.refused === kind) target.searchParams.delete("match");
      super(target, protocols);
      net.sockets.push(this);
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      // MsgType.Hash, then u32 tick and u32 hash.
      if (net.corrupt === net.rebuilds && data instanceof Uint8Array && data[0] === 3) {
        const wrong = data.slice();
        wrong[5] ^= 1;
        super.send(wrong);
        return;
      }
      super.send(data);
    }
  };
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, message: { type?: string } | null, ...rest: unknown[]) {
    if (message?.type === "restoreState") net.rebuilds++;
    return (post as (...args: unknown[]) => void).call(this, message, ...rest);
  } as Worker["postMessage"];
}

/** Far enough that a rebuild runs many catch-up slices, and every checkpoint of it is compared. */
const LONG_TICK = 2000;

test("a rejoin rebuilds from tick 0: after F5, an AI takeover and a long match", async ({ browser }, info) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest");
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

  const startedAt = Date.now();
  await guest.page.reload();
  await expectControl("reload at tick 200", startedAt, 7);
  expect(guest.page.url()).not.toMatch(/token|ticket/i);

  await leaveAndReturn("return after AI takeover", 10);

  await host.waitForMatchTick(LONG_TICK);
  await guest.waitForMatchTick(LONG_TICK, 60_000 + LONG_TICK * TICK_MS);
  await leaveAndReturn(`return at tick ${LONG_TICK}`, 13);
  // The rebuilt page holds every checkpoint since tick 0, not only the recent ones.
  expect(await guest.hashes(0, LONG_TICK)).toEqual(await host.hashes(0, LONG_TICK));

  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  for (const c of [host, guest]) {
    expect(c.errors).toEqual([]);
    await c.close();
  }
});

test("a dropped socket keeps the sim, and only a wrong or dead sim is rebuilt", async ({ browser }, info) => {
  const desyncs = await metric("relay", "desyncs_total");
  const host = await Client.open(browser, "host");
  const guest = await Client.open(browser, "guest", { initScript: instrument });
  await launchLobby([host, guest], "1v1", ["sylva", "rook"]);
  await Promise.all([host, guest].map((c) => c.waitForMatchTick(200)));

  const rebuilds = () => guest.page.evaluate(() => (window as unknown as { __net: Net }).__net.rebuilds);
  const aiHolds = async () => (await host.state())?.players[1].aiControlled;

  /**
   * Closes the socket and keeps new ones from opening for `ms`, or until the host shows that the AI took the slot;
   * returns the one that got through. `corrupt` spoils the hashes from the close on: in the same step, as a wrong hash
   * on the old socket would end the match.
   */
  const drop = async (block: number | "until takeover", { corrupt = false } = {}) => {
    const ms = block === "until takeover" ? Number.POSITIVE_INFINITY : block;
    const opened = guest.links.length;
    await guest.page.evaluate(
      ([blocked, spoil]) => {
        const net = (window as unknown as { __net: Net }).__net;
        net.blockedUntil = Date.now() + blocked;
        net.sockets.at(-1)?.close();
        if (spoil) net.corrupt = net.rebuilds;
      },
      [ms, corrupt] as const,
    );
    if (block === "until takeover") {
      // Not a fixed time: on a busy machine the host page can stand still for as long as the AI would hold the slot.
      await expect.poll(aiHolds, { message: "AI takeover", timeout: 60_000 }).toBe(true);
      await guest.page.evaluate(() => {
        (window as unknown as { __net: Net }).__net.blockedUntil = 0;
      });
    }
    const resumed = () => guest.links.slice(opened).find((l) => l.currentTurn !== null);
    await expect
      .poll(resumed, { message: "resumed in the page", timeout: (block === "until takeover" ? 0 : block) + 30_000 })
      .toBeTruthy();
    return resumed() as Link;
  };
  const expectControl = async (label: string, offset: number) => {
    await expect.poll(aiHolds, { message: `${label}: handed back` }).toBe(false);
    // The page remeshes on the first frame after a catch-up, which may still be to come.
    const pending = () =>
      guest.page.evaluate(() => (window as unknown as { __faultline: ClientHook }).__faultline.terrain.dirty.pending);
    await expect.poll(pending, { message: `${label}: remeshed` }).toBe(0);
    await expectWorldShown(host, guest, label);
    await expectInControl(host, guest, offset, label);
  };
  /** Exactly the missed turns arrive, and the sim that ran until the drop runs them. */
  const expectKept = async (label: string, link: Link) => {
    const currentTurn = link.currentTurn as number;
    await guest.waitForMatchTick(currentTurn);
    expect(link.from, label).toBeGreaterThan(0);
    await expect.poll(() => link.firstTurn, { message: label }).toBe(link.from);
    expect(link.history, `${label}: history turns`).toBe(currentTurn - link.from);
    expect(await rebuilds(), `${label}: rebuilds`).toBe(0);
    info.annotations.push({ type: "resume", description: `${label}: ${link.history} turns` });
  };
  const expectSameHashes = async (label: string) => {
    const to = await host.tick();
    await guest.waitForMatchTick(to);
    expect(await guest.hashes(0, to), label).toEqual(await host.hashes(0, to));
  };

  /** The path of every socket the page opened from the `since`th on. */
  const paths = (since: number) =>
    guest.page.evaluate(
      (i) => (window as unknown as { __net: Net }).__net.sockets.slice(i).map((s) => new URL(s.url).pathname),
      since,
    );
  const socketCount = async () => (await paths(0)).length;
  const refuse = (refused: Net["refused"]) =>
    guest.page.evaluate((kind) => {
      (window as unknown as { __net: Net }).__net.refused = kind;
    }, refused);

  // Until the client has been welcomed on a new path, `/ws` stays in turn with new ones. Refuse new paths through the
  // drops below, so that the last `welcome` is on `/ws` when a relay that serves only `/ws` is tried.
  await refuse("new");

  await expectKept("3 s drop", await drop(3000));
  await expectControl("3 s drop", 7);

  // Past the relay's 10 s silence timeout: the AI takes the slot, in the kept sim too.
  await expectKept("long drop", await drop("until takeover"));
  await expectControl("long drop", 10);

  for (const i of [1, 2, 3]) await expectKept(`quick drop ${i}`, await drop(0));
  await expectControl("three drops in a row", 13);
  await expectSameHashes("after every drop");

  // A relay that serves only `/ws` (ADR-0039 §2). The network is down, then back, and the browser says so: the client
  // tries a new path at once, which is refused, and gets in on `/ws` with the next attempt.
  const beforeOld = await socketCount();
  const linksBeforeOld = guest.links.length;
  await guest.page.evaluate(() => {
    const net = (window as unknown as { __net: Net }).__net;
    net.blockedUntil = Number.POSITIVE_INFINITY;
    net.sockets.at(-1)?.close();
  });
  // Only right after an attempt on a new path: the timer's next would take `/ws`, so a new one is `online`'s doing.
  const fired = await guest.page.waitForFunction(
    (since) => {
      const net = (window as unknown as { __net: Net }).__net;
      const last = net.sockets.at(-1);
      if (!last || net.sockets.length <= since || !/\/ws\/\d+$/.test(new URL(last.url).pathname)) return null;
      net.blockedUntil = 0;
      const count = net.sockets.length;
      window.dispatchEvent(new Event("online"));
      return count;
    },
    beforeOld,
    { polling: 50 },
  );
  const atOnline = (await fired.jsonValue()) as number;
  const back = () => guest.links.slice(linksBeforeOld).find((l) => l.currentTurn !== null);
  await expect.poll(back, { message: "back in by /ws" }).toBeTruthy();
  const [onOnline, ...later] = await paths(atOnline);
  expect(onOnline, "`online` takes a new path").toMatch(/^\/ws\/\d+$/);
  expect(later, "and `/ws` follows").toEqual(["/ws"]);
  await expectKept("return past a refused new path", back() as Link);
  await expectControl("return past a refused new path", 22);

  // `/ws` is refused, as a path Firefox holds back: the second retry gets in on a new one.
  await refuse("ws");
  const beforeNew = await socketCount();
  await expectKept("return on a new path", await drop(0));
  const retries = await paths(beforeNew);
  expect(retries[0], "the first retry").toBe("/ws");
  expect(retries.slice(1), "and the one that got in").toEqual([expect.stringMatching(/^\/ws\/\d+$/)]);
  await expectControl("return on a new path", 25);
  await refuse(null);

  // After that return `/ws` may be held back, so a quick drop takes another new path, also when `/ws` would work.
  const beforeAgain = await socketCount();
  await expectKept("quick drop after a return on a new path", await drop(0));
  const again = await paths(beforeAgain);
  expect(again, "one attempt, on a new path").toEqual([expect.stringMatching(/^\/ws\/\d+$/)]);
  expect(again, "not the one used before").not.toEqual(retries.slice(1));
  await expectControl("quick drop after a return on a new path", 28);

  // The AI holds the slot and the returning page's hashes are wrong: one resync, and no second one.
  await drop("until takeover", { corrupt: true });
  await expect.poll(rebuilds, { message: "resync after a wrong hash" }).toBe(1);
  await guest.waitForMatchTick(await host.tick());
  await expectControl("after a wrong hash", 16);
  expect(await rebuilds()).toBe(1);

  // A step that throws kills the sim where it stands. The page rebuilds it without waiting for a drop.
  const opened = guest.links.length;
  for (const worker of guest.page.workers()) {
    if (!worker.url().includes("sim")) continue;
    await worker.evaluate(() => {
      // The first turn the sim takes from its queue from now on throws halfway through the step.
      const remove = Map.prototype.delete;
      Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown) {
        if (typeof key === "number" && Array.isArray(this.get(key))) {
          Map.prototype.delete = remove;
          throw new Error("killed step");
        }
        return remove.call(this, key);
      };
    });
  }
  await expect.poll(rebuilds, { message: "rebuild after the killed step" }).toBe(2);
  // The dead sim stopped short of this, so only the rebuilt one gets there.
  const resumed = () => guest.links.slice(opened).find((l) => l.currentTurn !== null)?.currentTurn;
  await expect.poll(resumed, { message: "resumed after the killed step" }).toBeTruthy();
  await guest.waitForMatchTick(resumed() as number);
  await expectControl("after a killed step", 19);
  expect(await rebuilds()).toBe(2);
  expect(guest.links.slice(opened).map((l) => l.from)).toEqual([0]);
  await expectSameHashes("after the rebuild");

  expect(await metric("relay", "desyncs_total")).toBe(desyncs);
  expect(host.errors).toEqual([]);
  expect(guest.errors.filter((e) => !e.includes("killed step"))).toEqual([]);
  await Promise.all([host.close(), guest.close()]);
});
