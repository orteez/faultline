import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import {
  type Command,
  CommandKind,
  decodeMessage,
  encodeMessage,
  type MatchDescriptor,
  MsgType,
  NO_UNIT,
  PlayerControlMode,
  PROTOCOL_VERSION,
  SYSTEM_PLAYER,
} from "@faultline/protocol";
import { expect, test } from "@playwright/test";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SPECTATOR_PLAYER_ID = 0xfe;

interface ClientHook {
  sim: {
    cur: Int32Array;
    hashes: Map<number, number>;
    matchState: { players: { slot: number; aiControlled: boolean }[] } | null;
    send: (commands: Command[]) => void;
  };
}

interface WsClient {
  socket: Socket;
  role: "player" | "spectator" | null;
  playerId: number | null;
  buffer: Buffer;
  sendText: (text: string) => void;
  sendBinary: (bytes: Uint8Array) => void;
  sendPong: (payload: Buffer) => void;
  close: () => void;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(client: WsClient, onFrame: (opcode: number, payload: Buffer) => void): void {
  while (client.buffer.length >= 2) {
    const b0 = client.buffer[0];
    const b1 = client.buffer[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.buffer.length < 4) return;
      payloadLen = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (client.buffer.length < 10) return;
      const bigLen = client.buffer.readBigUInt64BE(2);
      payloadLen = Number(bigLen);
      offset = 10;
    }

    const maskLen = masked ? 4 : 0;
    const frameEnd = offset + maskLen + payloadLen;
    if (client.buffer.length < frameEnd) return;

    const payload = Buffer.from(client.buffer.subarray(offset + maskLen, frameEnd));
    if (masked) {
      const mask = client.buffer.subarray(offset, offset + 4);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i & 3];
      }
    }
    client.buffer = client.buffer.subarray(frameEnd);
    onFrame(opcode, payload);
  }
}

interface TestRelayHandle {
  port: number;
  close: () => Promise<void>;
}

function testDescriptor(matchId: string): MatchDescriptor {
  return {
    v: 1,
    matchId,
    versions: { sim: 0, protocol: PROTOCOL_VERSION, content: 0 },
    seed: 202604,
    mode: "1v1",
    map: { id: "procedural", hash: 0 },
    slots: [
      { slot: 0, team: 0, leader: "terra", controller: "human" },
      { slot: 1, team: 1, leader: "mara", controller: "human" },
    ],
    rules: { disasters: "off", startingSupply: 600, allowUnitlessTerraform: true },
  };
}

/**
 * Pure-Node RFC 6455 lockstep test relay (zero Go dependency).
 * Supports 2 player slots, turn history replay for spectators, and deterministic PlayerControl injection.
 */
async function startTestRelay(): Promise<TestRelayHandle> {
  const clients = new Set<WsClient>();
  const players: WsClient[] = [];
  const spectators = new Set<WsClient>();
  const pending = new Map<number, Command[]>();
  const emittedTurns: Uint8Array[] = [];
  let started = false;
  let nextTurn = 0;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let nextPlayerId = 0;

  const scheduleCommand = (tick: number, cmd: Command) => {
    const target = Math.max(tick, nextTurn);
    const list = pending.get(target);
    if (list) list.push(cmd);
    else pending.set(target, [cmd]);
  };

  const broadcastTurn = (bytes: Uint8Array) => {
    for (const c of clients) {
      if (c.role !== null) c.sendBinary(bytes);
    }
  };

  const startPump = () => {
    if (started) return;
    started = true;
    const startMsg = JSON.stringify({ type: "start", startTick: 0, players: [0, 1] });
    for (const p of players) p.sendText(startMsg);

    tickTimer = setInterval(() => {
      const tick = nextTurn++;
      if (tick === 20) {
        scheduleCommand(20, {
          kind: CommandKind.PlayerControl,
          player: SYSTEM_PLAYER,
          slot: 1,
          mode: PlayerControlMode.Ai,
        });
      }
      const cmds = pending.get(tick) ?? [];
      pending.delete(tick);
      const packet = encodeMessage({ type: MsgType.Turn, tick, commands: cmds });
      emittedTurns.push(packet);
      broadcastTurn(packet);
    }, 20);
  };

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const safeWrite = (buf: Buffer) => {
      if (!socket.destroyed && socket.writable) socket.write(buf);
    };

    const client: WsClient = {
      socket,
      role: null,
      playerId: null,
      buffer: Buffer.alloc(0),
      sendText: (text) => safeWrite(encodeWsFrame(0x1, Buffer.from(text, "utf8"))),
      sendBinary: (bytes) => safeWrite(encodeWsFrame(0x2, Buffer.from(bytes))),
      sendPong: (payload) => safeWrite(encodeWsFrame(0x0a, payload)),
      close: () => {
        if (!socket.destroyed) {
          safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
        }
      },
    };
    clients.add(client);

    socket.on("data", (chunk: Buffer) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      decodeWsFrames(client, (opcode, payload) => {
        if (opcode === 0x8) {
          client.close();
          return;
        }
        if (opcode === 0x9) {
          client.sendPong(payload);
          return;
        }
        if (opcode === 0x1) {
          let parsed: { type?: string; role?: string; matchId?: string };
          try {
            parsed = JSON.parse(payload.toString("utf8")) as { type?: string; role?: string; matchId?: string };
          } catch {
            return;
          }
          if (parsed.type !== "hello") return;
          const isSpectator = parsed.role === "spectator";
          if (isSpectator) {
            client.role = "spectator";
            client.playerId = SPECTATOR_PLAYER_ID;
            spectators.add(client);
            client.sendText(
              JSON.stringify({
                type: "welcome",
                protocolVersion: PROTOCOL_VERSION,
                playerId: SPECTATOR_PLAYER_ID,
                descriptor: testDescriptor(parsed.matchId ?? "e2e-online"),
                resumeToken: "",
                tickHz: 20,
                inputDelayTicks: 3,
                hashIntervalTicks: 50,
                startTick: 0,
              }),
            );
            client.sendText(JSON.stringify({ type: "start", startTick: 0, players: [0, 1] }));
            for (const turn of emittedTurns) {
              client.sendBinary(turn);
            }
          } else {
            const playerId = nextPlayerId++;
            client.role = "player";
            client.playerId = playerId;
            players.push(client);
            client.sendText(
              JSON.stringify({
                type: "welcome",
                protocolVersion: PROTOCOL_VERSION,
                playerId,
                descriptor: testDescriptor(parsed.matchId ?? "e2e-online"),
                resumeToken: "",
                tickHz: 20,
                inputDelayTicks: 3,
                hashIntervalTicks: 50,
                startTick: 0,
              }),
            );
            if (players.length === 2) {
              startPump();
            }
          }
          return;
        }
        if (opcode === 0x2) {
          const msg = decodeMessage(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
          if (msg.type === MsgType.Ping) {
            client.sendBinary(encodeMessage({ type: MsgType.Pong, nonce: msg.nonce }));
          } else if (msg.type === MsgType.Submit && client.role === "player" && client.playerId !== null) {
            for (const cmd of msg.commands) {
              scheduleCommand(msg.targetTick, { ...cmd, player: client.playerId });
            }
          }
        }
      });
    });

    const cleanup = () => {
      clients.delete(client);
      spectators.delete(client);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    port,
    close: async () => {
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      for (const c of clients) c.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("online lockstep relay keeps 2 clients and a late-joining spectator bit-identical (v0.4)", async ({
  context,
}, testInfo) => {
  const relay = await startTestRelay();
  try {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const attachErrorListeners = (label: string, p: typeof pageA) => {
      p.on("pageerror", (err) => pageErrors.push(`[${label}] ${err.message}`));
      p.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(`[${label}] ${msg.text()}`);
      });
    };
    attachErrorListeners("A", pageA);
    attachErrorListeners("B", pageB);

    await pageA.goto("about:blank");
    const hasWebgl2 = await pageA.evaluate(() => document.createElement("canvas").getContext("webgl2") !== null);
    if (!hasWebgl2 && testInfo.project.name !== "chromium") {
      test.skip(true, `Headless WebGL2 unavailable in ${testInfo.project.name}`);
    }

    const matchUrl = `http://127.0.0.1:4174/?webgl&e2e&match=e2e-online&relay=ws://127.0.0.1:${relay.port}/ws&map=procedural&disasters=off`;
    await Promise.all([pageA.goto(matchUrl), pageB.goto(matchUrl)]);

    await Promise.all([
      pageA.waitForFunction(
        () => {
          const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
          return Boolean(fl && fl.sim.cur[0] >= 10);
        },
        undefined,
        { timeout: 45_000 },
      ),
      pageB.waitForFunction(
        () => {
          const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
          return Boolean(fl && fl.sim.cur[0] >= 10);
        },
        undefined,
        { timeout: 45_000 },
      ),
    ]);

    // Submit a real Terraform command from player A through the relay to both tabs.
    await pageA.evaluate(
      ({ kind, unit }) => {
        const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
        fl.sim.send([{ kind, player: 0, unit, cx: 24, cy: 24, radius: 1, delta: 1 }]);
      },
      { kind: CommandKind.Terraform, unit: NO_UNIT },
    );

    const waitReady = (p: typeof pageA) =>
      p.waitForFunction(
        () => {
          const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
          const p1 = fl?.sim.matchState?.players.find((pl) => pl.slot === 1);
          return Boolean(fl && fl.sim.cur[0] >= 60 && fl.sim.hashes.has(50) && p1?.aiControlled === true);
        },
        undefined,
        { timeout: 45_000 },
      );

    await Promise.all([waitReady(pageA), waitReady(pageB)]);

    const readHash50 = (p: typeof pageA) =>
      p.evaluate(() => {
        const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
        const p1 = fl.sim.matchState?.players.find((pl) => pl.slot === 1);
        return {
          hash50: fl.sim.hashes.get(50),
          aiControlled: Boolean(p1?.aiControlled),
        };
      });

    const resA = await readHash50(pageA);
    const resB = await readHash50(pageB);
    expect(resA.hash50).toBeDefined();
    expect(resA.hash50).not.toBe(0);
    expect(resA.hash50).toBe(resB.hash50);
    expect(resA.aiControlled).toBe(true);
    expect(resB.aiControlled).toBe(true);

    // Late-joining spectator replays turn history and matches players at tick 50.
    const pageS = await context.newPage();
    attachErrorListeners("S", pageS);
    await pageS.goto(`${matchUrl}&spectate=1`);
    await pageS.waitForFunction(
      () => {
        const fl = (window as unknown as { __faultline?: ClientHook }).__faultline;
        return Boolean(fl && fl.sim.cur[0] >= 50 && fl.sim.hashes.has(50));
      },
      undefined,
      { timeout: 45_000 },
    );

    const resS = await pageS.evaluate(() => {
      const fl = (window as unknown as { __faultline: ClientHook }).__faultline;
      const barText = document.querySelector("#replay-bar")?.textContent ?? "";
      const card = document.querySelector<HTMLElement>("#hud-command-card");
      return {
        hash50: fl.sim.hashes.get(50),
        barText,
        cardDisplay: card?.style.display ?? "",
      };
    });

    expect(resS.hash50).toBe(resA.hash50);
    expect(resS.barText).toContain("SPECTATOR");
    expect(resS.cardDisplay).toBe("none");
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);

    await Promise.all([pageA.close(), pageB.close(), pageS.close()]);
  } finally {
    await relay.close();
  }
});
