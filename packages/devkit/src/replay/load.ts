import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { type MapOptions, readFlr, replayToDoc } from "./flr.ts";
import { parseReplayDoc, type ReplayDoc, ReplayFormatError } from "./format.ts";

/** Gzipped or raw FLR (any version), as opposed to JSON. */
export function isBinaryReplay(bytes: Uint8Array): boolean {
  return (bytes[0] === 0x1f && bytes[1] === 0x8b) || (bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x52);
}

/** Parses the bytes of a `.flr` (FLR2) or `.json` replay. */
export function parseReplayFile(bytes: Buffer, name: string, opts: MapOptions = {}): ReplayDoc {
  if (isBinaryReplay(bytes)) return replayToDoc(readFlr(bytes, name), name, opts);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new ReplayFormatError(`${name}: invalid JSON (${(err as Error).message})`);
  }
  return parseReplayDoc(raw, name);
}

export function loadReplayFile(path: string, opts: MapOptions = {}): ReplayDoc {
  return parseReplayFile(readFileSync(path), basename(path), opts);
}
