/** The proxy and the limits of the drop measurement (`rejoin-budget/drop.ts`, ADR-0039 §5). No browser is needed. */
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { expect, test } from "@playwright/test";
import { controlLimitMs, defaultDrops, openLimitMs } from "../rejoin-budget/limits.ts";
import { DropProxy } from "../rejoin-budget/proxy.ts";

/** Connects and sends one word; resolves with the socket and the echo. */
async function echo(port: number, word: string): Promise<{ socket: Socket; reply: string }> {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(word);
  const [data] = await once(socket, "data");
  return { socket, reply: String(data) };
}

test("a drop cuts the connection, refuses new ones and then listens on the same port", async () => {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const proxy = await DropProxy.start((server.address() as AddressInfo).port);
  const { port } = proxy;
  try {
    const before = await echo(port, "before");
    expect(before.reply).toBe("before");
    const cut = once(before.socket, "close");

    const startedAt = performance.timeOrigin + performance.now();
    const dropped = proxy.drop(500);
    await cut;
    await expect(echo(port, "during")).rejects.toMatchObject({ code: "ECONNREFUSED" });
    // Timers may fire a millisecond early.
    expect((await dropped) - startedAt).toBeGreaterThanOrEqual(499);

    expect(proxy.port).toBe(port);
    const after = await echo(port, "after");
    expect(after.reply).toBe("after");
    after.socket.destroy();
  } finally {
    await proxy.close();
    server.close();
  }
});

test("the drop lengths and their limits are those of ADR-0039", () => {
  expect(defaultDrops("chromium")).toEqual([3, 10, 12]);
  expect(defaultDrops("webkit")).toEqual([3, 10, 12]);
  expect(defaultDrops("firefox")).toEqual([3, 10, 12, 30]);
  for (const browser of ["chromium", "firefox", "webkit"]) {
    expect([3, 10, 12].map((d) => openLimitMs(browser, d))).toEqual([3500, 6000, 6000]);
  }
  for (const browser of ["chromium", "firefox", "webkit"]) {
    expect([3, 10, 12].map((d) => controlLimitMs(browser, d))).toEqual([1000, 1000, 1000]);
    // A 40 s drop is recorded without a limit.
    expect([controlLimitMs(browser, 40), openLimitMs(browser, 40)]).toEqual([undefined, undefined]);
  }
  expect(openLimitMs("firefox", 30)).toBe(8000);
  expect(controlLimitMs("firefox", 30)).toBe(1000);
  // The other browsers are not judged at 30 s.
  expect(controlLimitMs("chromium", 30)).toBeUndefined();
  expect(openLimitMs("chromium", 30)).toBeUndefined();
});
