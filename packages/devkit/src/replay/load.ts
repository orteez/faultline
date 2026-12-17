import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { decodeFlr } from "./flr.ts";
import { parseReplayDoc, type ReplayDoc } from "./format.ts";

/** Loads a `.flr` (binary, gzipped) or `.json` replay. */
export function loadReplayFile(path: string): ReplayDoc {
  const bytes = readFileSync(path);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return decodeFlr(bytes, basename(path));
  return parseReplayDoc(JSON.parse(bytes.toString("utf8")), basename(path));
}
