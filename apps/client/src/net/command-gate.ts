/**
 * Whether the player can give orders, and what to tell them when they cannot (ADR-0036 §5, §7). One rule drives
 * sending, order sounds, markers and the banner together, so that nothing confirms an order that is dropped.
 */
import type { RelayConnectionState } from "./relay-client.ts";

/** How long the banner says control is returning, before it only says that the AI is in command. */
export const RETURNING_TEXT_MS = 10_000;
export const BACK_NOTICE_MS = 4000;

export interface CommandGate {
  spectator: boolean;
  connection: RelayConnectionState;
  /** The relay has not yet answered the last resume. */
  resuming: boolean;
  /** The sim has reached the last `resumeState`'s turn and no catch-up is active. */
  level: boolean;
  /** The AI holds our slot. */
  aiHeld: boolean;
  /** The match has ended. */
  ended: boolean;
}

export function canCommand(gate: CommandGate): boolean {
  return (
    !gate.spectator && gate.connection === "connected" && !gate.resuming && gate.level && !gate.aiHeld && !gate.ended
  );
}

export type CommandNoticeKind = "returning" | "held" | "back";

/** The AI-takeover half of the banner, which depends on what happened before. */
export class CommandNotice {
  private wasHeld = false;
  private shownSince: number | null = null;
  private backUntil: number | null = null;

  /** The AI was seen in command, also while no frame was being drawn. */
  held(): void {
    this.wasHeld = true;
  }

  update(now: number, gate: CommandGate): CommandNoticeKind | null {
    if (gate.spectator || gate.ended) {
      this.wasHeld = false;
      this.shownSince = null;
      this.backUntil = null;
      return null;
    }
    if (gate.aiHeld) {
      this.wasHeld = true;
      this.backUntil = null;
      if (gate.connection !== "connected") {
        this.shownSince = null;
        return null;
      }
      this.shownSince ??= now;
      return now - this.shownSince < RETURNING_TEXT_MS ? "returning" : "held";
    }
    this.shownSince = null;
    if (!canCommand(gate)) return null;
    if (this.wasHeld) {
      this.wasHeld = false;
      this.backUntil = now + BACK_NOTICE_MS;
    }
    return this.backUntil !== null && now < this.backUntil ? "back" : null;
  }
}
