/** ADR-0026 §4–§5. One client's map is altered in the browser only; the match must never run a tick. */
import { fnv1aBytes } from "@faultline/sim";
import { type Browser, expect, test } from "@playwright/test";
import { Client, launchLobby, storedResult } from "./harness.ts";
import { SHARED } from "./services.ts";

/** Raises one cell of the map the online sim worker is built from, after the client has checked the FMAP's hash. */
function alterSimMap(): void {
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
    const msg = args[0] as { type?: string; mode?: string; config?: { map?: { heights: Uint8Array } } };
    if (msg?.type === "init" && msg.mode === "lockstep" && msg.config?.map) {
      const heights = msg.config.map.heights.slice();
      heights[heights.length >> 1] ^= 1;
      args[0] = { ...msg, config: { ...msg.config, map: { ...msg.config.map, heights } } };
    }
    return post.apply(this, args);
  } as Worker["postMessage"];
}

/** A valid FMAP with other bytes: one letter of its name changes case, and the trailing checksum follows. */
function renamed(fmap: Buffer): Buffer {
  const out = Buffer.from(fmap);
  const at = out.indexOf('"name":"');
  expect(at, "map name in the FMAP").toBeGreaterThan(0);
  out[at + '"name":"'.length] ^= 0x20;
  out.writeUInt32LE(fnv1aBytes(out.subarray(0, -4)), out.length - 4);
  return out;
}

/** The match is over without having started: nothing was broadcast and there is nothing to replay. */
async function expectNeverStarted(
  matchId: string,
  reason: string,
  clients: Client[],
  errors: Record<string, string[]> = {},
): Promise<void> {
  expect(await storedResult(matchId)).toMatchObject({ reason, started: false, winnerTeam: -1 });
  expect((await fetch(`${SHARED.apiUrl}/v1/replays/${matchId}`)).status).toBe(404);
  for (const c of clients) {
    expect(c.turnFrames, `${c.label}: TURN frames`).toBe(0);
    expect(c.errors).toEqual(errors[c.label] ?? []);
    await c.close();
  }
}

async function open(browser: Browser, initScript?: () => void): Promise<Client[]> {
  return [await Client.open(browser, "host"), await Client.open(browser, "guest", { initScript })];
}

test("a different map in one simulation is rejected with setup_mismatch at tick 0", async ({ browser }) => {
  const clients = await open(browser, alterSimMap);
  const { matchId } = await launchLobby(clients, "1v1", ["terra", "vex"]);
  for (const c of clients) {
    await expect(
      c.page.getByText("Match setup differs between players — refresh and start a new match."),
      c.label,
    ).toBeVisible({ timeout: 60_000 });
  }
  await expectNeverStarted(matchId, "setup_mismatch", clients);
});

test("an FMAP unlike the descriptor's is refused by that client, and the match is abandoned", async ({ browser }) => {
  const clients = await open(browser);
  const [host, guest] = clients;
  let served = 0;
  await guest.page.route("**/maps/sunlit-canyon.fmap", async (route) => {
    const response = await route.fetch();
    served++;
    await route.fulfill({ response, body: renamed(await response.body()) });
  });
  const { matchId } = await launchLobby(clients, "1v1", ["terra", "vex"]);

  const refusal = `Map "sunlit-canyon" differs from the match's copy — refresh to update.`;
  await expect(guest.page.getByText(refusal)).toBeVisible({ timeout: 60_000 });
  expect(served).toBeGreaterThan(0);
  // The altered client never reports tick 0, so the relay releases the room after its 60 s forming timeout.
  await expect(host.page.getByText("Match ended — abandoned.")).toBeVisible({ timeout: 90_000 });
  // A failed boot is also thrown, so that it reaches the console.
  await expectNeverStarted(matchId, "abandoned", clients, { guest: [`[guest] ${refusal}`] });
});
