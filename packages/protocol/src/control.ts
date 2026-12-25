/**
 * Lockstep-recovery and lifecycle control messages (JSON text frames; ADR-0029, ADR-0030).
 * Mirrored in server/internal/protocol/control.go.
 */
import { ProtocolError } from "./commands.ts";
import { DESCRIPTOR_ID_PATTERN } from "./descriptor.ts";

/** Largest snapshot carried in `resumeState` / `snapshotUpload`, before base64. */
export const MAX_SNAPSHOT_BYTES = 2 << 20;
const MAX_SNAPSHOT_BASE64 = Math.ceil(MAX_SNAPSHOT_BYTES / 3) * 4;

/** Win conditions a client can report. Mirrors the sim's `MatchEndReason`. */
export const MATCH_RESULT_REASONS = ["elimination", "control", "timeout"] as const;
export type MatchResultReason = (typeof MATCH_RESULT_REASONS)[number];

/** Why the relay ended a match (ADR-0030). */
export const MATCH_END_REASONS = [
  "result",
  "unresolved",
  "abandoned",
  "desync",
  "time_limit",
  "relay_shutdown",
] as const;
export type MatchEndNotice = (typeof MATCH_END_REASONS)[number];

/**
 * relay → client. Always follows a resume or spectate `welcome`; may also arrive on a live connection to resync an
 * outlier. `data: null` means no snapshot: build tick 0 from the descriptor (`tick` and `hash` are then 0).
 */
export interface ResumeStateControlMessage {
  type: "resumeState";
  tick: number;
  hash: number;
  /** Base64 snapshot bytes. */
  data: string | null;
  /** TURNs `tick .. currentTurn - 1` follow this message. */
  currentTurn: number;
}

/** client → relay. The snapshot at `tick` did not hash to `hash`; retry with an older one. */
export interface SnapshotRejectedControlMessage {
  type: "snapshotRejected";
  tick: number;
  hash: number;
}

/** client → relay. `hash` is the state hash at checkpoint `tick`. */
export interface CaughtUpControlMessage {
  type: "caughtUp";
  tick: number;
  hash: number;
}

/** client → relay, once the sim reports an outcome. */
export interface MatchResultControlMessage {
  type: "matchResult";
  tick: number;
  /** Winning team, or -1 for a draw. */
  winnerTeam: number;
  reason: MatchResultReason;
  /** State hash after `tick` ticks. */
  hash: number;
}

/** relay → client. No further TURNs follow. */
export interface MatchEndControlMessage {
  type: "matchEnd";
  reason: MatchEndNotice;
  /** Winning team, or -1 when there is none. */
  winnerTeam: number;
  tick: number;
}

/** relay → client (ADR-0032). Run the bot in `slot`: submit its commands with `player = slot`. */
export interface BotHostControlMessage {
  type: "botHost";
  slot: number;
  /** Bot difficulty, from the descriptor. */
  bot: string;
}

/** relay → client. Stop running the bot in `slot`. */
export interface BotHostEndControlMessage {
  type: "botHostEnd";
  slot: number;
}

/** relay → client (ADR-0038). `slot` has been silent; the AI takes over in `takeoverInMs`. Display only. */
export interface PlayerQuietControlMessage {
  type: "playerQuiet";
  slot: number;
  takeoverInMs: number;
}

export type CheckedControlMessage =
  | BotHostControlMessage
  | BotHostEndControlMessage
  | ResumeStateControlMessage
  | SnapshotRejectedControlMessage
  | CaughtUpControlMessage
  | MatchResultControlMessage
  | MatchEndControlMessage
  | PlayerQuietControlMessage;

/** Strictly parses the control messages above. Unknown keys are ignored. */
export function parseControlMessage(text: string): CheckedControlMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProtocolError("control message is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ProtocolError("control message must be an object");
  }
  const m = raw as Record<string, unknown>;
  const int = (k: string, min = 0, max = 0xffffffff): number => {
    const v = m[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new ProtocolError(`control.${k} must be an integer ${min}..${max}`);
    }
    return v + 0;
  };
  const oneOf = <T extends string>(k: string, values: readonly T[]): T => {
    if (!values.includes(m[k] as T)) throw new ProtocolError(`control.${k} is not a known value`);
    return m[k] as T;
  };
  switch (m.type) {
    case "resumeState": {
      const tick = int("tick");
      const hash = int("hash");
      const data = m.data;
      if (data === null) {
        if (tick !== 0 || hash !== 0) throw new ProtocolError("control.data is null but tick/hash are not 0");
      } else if (
        typeof data !== "string" ||
        data.length === 0 ||
        data.length > MAX_SNAPSHOT_BASE64 ||
        data.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
      ) {
        throw new ProtocolError("control.data must be base64 or null");
      }
      return { type: m.type, tick, hash, data, currentTurn: int("currentTurn") };
    }
    case "snapshotRejected":
    case "caughtUp":
      return { type: m.type, tick: int("tick"), hash: int("hash") };
    case "matchResult":
      return {
        type: m.type,
        tick: int("tick"),
        winnerTeam: int("winnerTeam", -1, 7),
        reason: oneOf("reason", MATCH_RESULT_REASONS),
        hash: int("hash"),
      };
    case "matchEnd":
      return {
        type: m.type,
        reason: oneOf("reason", MATCH_END_REASONS),
        winnerTeam: int("winnerTeam", -1, 7),
        tick: int("tick"),
      };
    case "botHost": {
      const bot = m.bot;
      if (typeof bot !== "string" || !DESCRIPTOR_ID_PATTERN.test(bot)) {
        throw new ProtocolError("control.bot is not a valid id");
      }
      return { type: m.type, slot: int("slot", 0, 7), bot };
    }
    case "botHostEnd":
      return { type: m.type, slot: int("slot", 0, 7) };
    case "playerQuiet":
      return { type: m.type, slot: int("slot", 0, 7), takeoverInMs: int("takeoverInMs") };
    default:
      throw new ProtocolError(`unknown control type ${String(m.type)}`);
  }
}
