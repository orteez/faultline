/**
 * FLR2 in the browser (ADR-0027): gzip around the `@faultline/protocol` codec, recording a match, and loading one for
 * playback. Every refusal is an Error whose message is meant for the player. The sim config always comes from the
 * embedded descriptor through `matchConfig`; the sim worker checks the checkpoints while it plays.
 */
import type { BiomeId } from "@faultline/art-tokens";
import { CONTENT_VERSION } from "@faultline/content";
import {
  decodeReplay,
  encodeReplay,
  MAX_REPLAY_BYTES,
  type MatchDescriptor,
  type MatchEndNotice,
  PROCEDURAL_MAP_ID,
  PROTOCOL_VERSION,
  type Replay,
  ReplayResult,
} from "@faultline/protocol";
import { type RecordedCheckpoint, type ReplayDataPayload, SIM_VERSION, type SimConfig } from "@faultline/sim";
import { decodeClientMap, type LoadedClientMap, loadStarterMap } from "../map-loader.ts";
import { descriptorId, matchConfig } from "../sim-config.ts";

/** The api keeps this type, so a shared replay downloads as what it is. */
export const REPLAY_CONTENT_TYPE = "application/x-faultline-replay";
export const PENDING_REPLAY_KEY = "faultline.replay.pending.v2";

export const OLD_REPLAY_MESSAGE =
  "This replay was saved by an older version of Faultline (faultline-golden@1 JSON). That format is not supported: it does not record the map or leaders, so it cannot be played back correctly.";

async function pipe(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
  limit: number,
): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(transform).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("This replay file is too large.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** gzip(FLR2). */
export function encodeReplayFile(replay: Replay): Promise<Uint8Array> {
  return pipe(encodeReplay(replay), new CompressionStream("gzip"), MAX_REPLAY_BYTES);
}

/** Reads a gzipped or already inflated FLR2 file. */
export async function decodeReplayFile(file: Uint8Array): Promise<Replay> {
  let raw = file;
  if (file[0] === 0x1f && file[1] === 0x8b) {
    try {
      raw = await pipe(file, new DecompressionStream("gzip"), MAX_REPLAY_BYTES);
    } catch (err) {
      throw new Error(`This replay file is damaged (${err instanceof Error ? err.message : String(err)}).`);
    }
  }
  // "{", after optional whitespace or a byte order mark: a JSON replay from v0.2–v0.4.
  const first = raw.subarray(0, 16).find((b) => b > 0x20 && b !== 0xef && b !== 0xbb && b !== 0xbf);
  if (first === 0x7b) throw new Error(OLD_REPLAY_MESSAGE);
  return decodeReplay(raw);
}

const hex8 = (n: number): string => `0x${(n >>> 0).toString(16).padStart(8, "0")}`;

function checkVersions(need: MatchDescriptor["versions"]): void {
  if (need.sim === SIM_VERSION && need.protocol === PROTOCOL_VERSION && need.content === CONTENT_VERSION) return;
  const triple = (sim: number, protocol: number, content: number) =>
    `sim ${sim} / protocol ${protocol} / content ${hex8(content)}`;
  throw new Error(
    `This replay needs Faultline ${triple(need.sim, need.protocol, need.content)}; this build is ${triple(SIM_VERSION, PROTOCOL_VERSION, CONTENT_VERSION)}.`,
  );
}

export interface ReplayMatch {
  replay: Replay;
  /** The file as loaded, for saving and sharing. */
  file: Uint8Array;
  config: SimConfig;
  /** What the worker verifies: the recorded checkpoints, plus `finalHash` at `endTick`. */
  checkpoints: RecordedCheckpoint[];
  biome: BiomeId;
  mapName: string;
}

export interface LoadReplayOptions {
  /** Where shipped maps come from. */
  loadMap?: (id: string) => Promise<LoadedClientMap | null>;
}

/** Refuses a wrong version triple or map (by id and hash); never substitutes anything. */
export async function loadReplayMatch(file: Uint8Array, opts: LoadReplayOptions = {}): Promise<ReplayMatch> {
  const replay = await decodeReplayFile(file);
  const { descriptor } = replay;
  checkVersions(descriptor.versions);
  let map: LoadedClientMap | null = null;
  if (descriptor.map.id !== PROCEDURAL_MAP_ID) {
    if (replay.map) {
      // The codec has already checked these bytes against `map.hash`.
      const embedded = decodeClientMap(replay.map);
      map = { ...embedded, id: descriptorId(embedded.id) };
    } else {
      map = await (opts.loadMap ?? loadStarterMap)(descriptor.map.id);
    }
  }
  const config = matchConfig(descriptor, map);
  const checkpoints = [...replay.checkpoints];
  if (replay.finalHash !== 0 && checkpoints.at(-1)?.tick !== replay.endTick) {
    checkpoints.push({ tick: replay.endTick, hash: replay.finalHash });
  }
  return {
    replay,
    file,
    config,
    checkpoints,
    biome: map?.biome ?? "canyon",
    mapName: map?.name ?? PROCEDURAL_MAP_ID,
  };
}

export function mismatchMessage(m: { tick: number; expected: number; actual: number }): string {
  return `This replay is out of sync at tick ${m.tick} (recorded ${hex8(m.expected)}, got ${hex8(m.actual)}). Playback stopped.`;
}

const RELAY_RESULTS = {
  result: ReplayResult.Unknown,
  unresolved: ReplayResult.Unresolved,
  abandoned: ReplayResult.Abandoned,
  desync: ReplayResult.Desync,
  time_limit: ReplayResult.TimeLimit,
  relay_shutdown: ReplayResult.RelayShutdown,
} as const satisfies Record<MatchEndNotice, ReplayResult>;

export function relayEndResult(end: { reason: MatchEndNotice } | null): ReplayResult {
  return end ? RELAY_RESULTS[end.reason] : ReplayResult.Unknown;
}

const OUTCOME_RESULTS = {
  elimination: ReplayResult.Elimination,
  control: ReplayResult.Control,
  timeout: ReplayResult.Timeout,
} as const;

export interface RecordedMatchInfo {
  outcome?: { winnerTeam: number; reason: keyof typeof OUTCOME_RESULTS } | null;
  /** How the relay ended the match, when the sim itself has no outcome. */
  endResult?: ReplayResult;
  /** FMAP bytes, only for a map that does not ship with the game. */
  map?: Uint8Array;
  startedAtUnixMs?: number;
}

/** The worker's recording of the match `descriptor` set up, as a replay. */
export function buildReplay(
  descriptor: MatchDescriptor,
  data: ReplayDataPayload,
  info: RecordedMatchInfo = {},
): Replay {
  if (!data.historyComplete) {
    throw new Error("This match can't be saved: the game resynced from a snapshot, so earlier turns are missing.");
  }
  const last = data.checkpoints.at(-1);
  return {
    descriptor,
    ...(info.map ? { map: info.map } : {}),
    startedAtUnixMs: info.startedAtUnixMs ?? 0,
    names: [],
    turns: data.commands.filter((t) => t.tick < data.ticks),
    checkpoints: data.checkpoints,
    endTick: data.ticks,
    result: info.outcome ? OUTCOME_RESULTS[info.outcome.reason] : (info.endResult ?? ReplayResult.Unknown),
    winnerTeam: info.outcome?.winnerTeam ?? -1,
    finalHash: last?.tick === data.ticks ? last.hash : 0,
  };
}

/** Hands a replay to the next page load (`?replay=1`). Throws when the browser will not store it. */
export function storePendingReplay(file: Uint8Array): void {
  let binary = "";
  for (let i = 0; i < file.length; i += 0x8000) binary += String.fromCharCode(...file.subarray(i, i + 0x8000));
  try {
    sessionStorage.setItem(PENDING_REPLAY_KEY, btoa(binary));
  } catch {
    throw new Error("The browser would not store this replay for playback.");
  }
}

export function readPendingReplay(): Uint8Array | null {
  try {
    const text = sessionStorage.getItem(PENDING_REPLAY_KEY);
    return text ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) : null;
  } catch {
    return null;
  }
}
