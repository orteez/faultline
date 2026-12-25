/**
 * Ports and per-run secrets of the real-server suite. The Playwright runner evaluates this first and its workers and
 * web servers inherit `process.env`, so all of them see the same keys.
 */
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Which copy of the servers this run uses: `parallel.ts` runs several, each on ports of its own. */
const STACK = Number(process.env.E2E_STACK ?? 0);
const local = (port: number) => `127.0.0.1:${port + STACK * 10}`;

export const CLIENT_URL = `http://${local(4191)}`;
export const RELAY_ADDR = local(18790);
export const API_ADDR = local(18791);
/** For a test that stops and restarts servers of its own (`OwnStack`). */
export const OWN_RELAY_ADDR = local(18792);
export const OWN_API_ADDR = local(18793);
export const RELAY_HTTP_URL = `http://${RELAY_ADDR}`;
export const RELAY_WS_URL = `ws://${RELAY_ADDR}/ws`;
export const API_URL = `http://${API_ADDR}`;

/** PKCS#8 and SPKI wrap a raw Ed25519 key in a fixed prefix. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function publicKeyOf(seed: Buffer): string {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  return createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
}

process.env.E2E_RUN_DIR ??= mkdtempSync(join(tmpdir(), "faultline-e2e-"));
process.env.E2E_TICKET_SEED ??= randomBytes(32).toString("base64");
process.env.E2E_TOKEN_SECRET ??= randomBytes(32).toString("hex");
process.env.E2E_SERVICE_TOKEN ??= randomBytes(32).toString("hex");

export const RUN_DIR = process.env.E2E_RUN_DIR;
export const TICKET_SEED = process.env.E2E_TICKET_SEED;
export const TICKET_PUBLIC_KEY = publicKeyOf(Buffer.from(TICKET_SEED, "base64"));
export const TOKEN_SECRET = process.env.E2E_TOKEN_SECRET;
export const SERVICE_TOKEN = process.env.E2E_SERVICE_TOKEN;
