/**
 * Covers the game while the sim catches up (rejoin, reload, resync, spectator join): progress, and a way out that works
 * whatever becomes of the rebuild. `CatchUpScreen` is DOM-free; `createCatchUpView` draws it.
 */
import { UI } from "@faultline/art-tokens";
import type { CatchUpTracker } from "../catch-up.ts";
import type { RelayConnectionState } from "../net/relay-client.ts";

/** A catch-up shorter than this shows nothing: the last frame stays up. */
export const SHOW_DELAY_MS = 300;
/** No progress for this long, while connected, counts as a failed rebuild. */
export const STALL_MS = 15_000;
const POLL_MS = 100;

export interface CatchUpStatus {
  connection: RelayConnectionState;
  /** The match is over, or the relay refused us: why. */
  endText: string | null;
}

export interface CatchUpModel {
  title: string;
  detail: string;
  percent: number;
  /** Offers a reload next to leaving. */
  failed: boolean;
  /** False hides the progress bar: nothing is being run. */
  bar?: boolean;
}

/** The permanent state: the client has given up restoring the match (ADR-0036 §3). */
const GAVE_UP: CatchUpModel = {
  title: "The match could not be restored",
  detail: "Reload to try again.",
  percent: 0,
  failed: true,
  bar: false,
};

export function formatCatchUp(progress: number, status: CatchUpStatus, stalled: boolean): CatchUpModel {
  const percent = Math.max(0, Math.min(100, Math.floor(progress * 100)));
  if (status.endText !== null && (stalled || status.connection !== "connected")) {
    return { title: "Could not catch up", detail: status.endText, percent, failed: true };
  }
  if (status.connection === "closed" || status.connection === "rejected") {
    return { title: "Connection lost", detail: "The match server could not be reached.", percent, failed: true };
  }
  if (status.connection !== "connected") {
    return { title: "Connection lost", detail: "Reconnecting to the match…", percent, failed: false };
  }
  if (stalled) {
    return { title: "Catching up has stopped", detail: "Reload to try again.", percent, failed: true };
  }
  return { title: "Catching up with the match", detail: "Replaying what you missed…", percent, failed: false };
}

export interface CatchUpView {
  show(model: CatchUpModel): void;
  hide(): void;
}

export interface CatchUpScreenOptions {
  tracker: Pick<CatchUpTracker, "active" | "progress">;
  view: CatchUpView;
  status: () => CatchUpStatus;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export class CatchUpScreen {
  private readonly opts: CatchUpScreenOptions;
  private readonly now: () => number;
  private timer: unknown = null;
  private shown = false;
  private startedAt = 0;
  private progress = 0;
  private progressAt = 0;
  private error: string | null = null;
  private gaveUp = false;

  constructor(opts: CatchUpScreenOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Call whenever the tracker changes. Polls on its own in between: a hidden tab has no frames. */
  update(): void {
    if (this.gaveUp) return;
    const { tracker } = this.opts;
    if (!tracker.active) {
      this.stop();
      return;
    }
    const now = this.now();
    if (this.timer === null) {
      this.startedAt = now;
      this.progress = tracker.progress;
      this.progressAt = now;
      const every = this.opts.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
      this.timer = every(() => this.update(), POLL_MS);
    }
    const status = this.opts.status();
    // A new rebuild starts over from 0, and a dropped socket is not the rebuild's fault.
    if (tracker.progress !== this.progress || status.connection !== "connected") {
      this.progress = tracker.progress;
      this.progressAt = now;
      this.error = null;
    }
    const stalled = this.error !== null || now - this.progressAt >= STALL_MS;
    const failed = stalled || status.connection === "closed" || status.connection === "rejected";
    if (!this.shown && !failed && now - this.startedAt < SHOW_DELAY_MS) return;
    this.shown = true;
    const model = formatCatchUp(tracker.progress, status, stalled);
    this.opts.view.show(this.error === null ? model : { ...model, detail: this.error });
  }

  /** The sim worker reported an error: do not wait for the stall timeout. */
  fail(message: string): void {
    if (!this.opts.tracker.active || this.gaveUp) return;
    this.error = message;
    this.update();
  }

  /** Shows that the match cannot be restored, whether or not a catch-up is running. Nothing takes it down. */
  giveUp(): void {
    this.stop();
    this.gaveUp = true;
    this.shown = true;
    this.opts.view.show(GAVE_UP);
  }

  dispose(): void {
    this.stop();
  }

  private stop(): void {
    this.error = null;
    if (this.timer !== null) {
      (this.opts.clearInterval ?? ((h) => globalThis.clearInterval(h as number)))(this.timer);
      this.timer = null;
    }
    if (this.shown) {
      this.shown = false;
      this.opts.view.hide();
    }
  }
}

const BUTTON_STYLE = {
  padding: "8px 16px",
  borderRadius: "999px",
  border: `1px solid ${UI.panelBorder}`,
  background: UI.panel,
  color: UI.text,
  font: "600 14px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
  cursor: "pointer",
};

/** An opaque full-screen cover, built on first use. Nothing in it moves but the bar's width. */
export function createCatchUpView(actions: { leave: () => void; reload: () => void }): CatchUpView {
  let root: HTMLElement | null = null;
  const build = () => {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, style: Partial<CSSStyleDeclaration> = {}) => {
      const node = document.createElement(tag);
      Object.assign(node.style, style);
      return node;
    };
    const screen = el("div", {
      position: "fixed",
      inset: "0",
      zIndex: "1000",
      display: "none",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: "14px",
      padding: "0 24px",
      textAlign: "center",
      background: "#1b2433",
      color: UI.text,
    });
    screen.id = "catch-up-screen";
    screen.tabIndex = -1;
    const title = el("h1", { margin: "0", fontSize: "20px", letterSpacing: "0.04em" });
    const detail = el("p", { margin: "0", color: UI.textDim });
    // Announced when the words change, not on every step of the bar.
    const announced = el("div", { display: "contents" });
    announced.setAttribute("role", "status");
    announced.append(title, detail);
    const bar = el("div", {
      width: "min(360px, 100%)",
      height: "10px",
      borderRadius: "999px",
      overflow: "hidden",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
    });
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Catch-up progress");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const fill = el("div", { height: "100%", width: "0%", background: UI.accent });
    bar.append(fill);
    const percent = el("div", { fontVariantNumeric: "tabular-nums" });
    percent.setAttribute("aria-hidden", "true");
    const buttons = el("div", { display: "flex", gap: "10px", marginTop: "8px" });
    const reload = el("button", BUTTON_STYLE);
    reload.type = "button";
    reload.textContent = "Reload";
    reload.addEventListener("click", actions.reload);
    const leave = el("button", BUTTON_STYLE);
    leave.type = "button";
    leave.textContent = "Leave match";
    leave.addEventListener("click", actions.leave);
    buttons.append(reload, leave);
    screen.append(announced, bar, percent, buttons);
    document.body.append(screen);
    return { screen, title, detail, bar, fill, percent, reload, leave };
  };
  let parts: ReturnType<typeof build> | null = null;
  // Writing the same text again would announce it again.
  const write = (node: HTMLElement, value: string) => {
    if (node.textContent !== value) node.textContent = value;
  };
  return {
    show(model) {
      parts ??= build();
      root = parts.screen;
      write(parts.title, model.title);
      write(parts.detail, model.detail);
      write(parts.percent, `${model.percent}%`);
      parts.fill.style.width = `${model.percent}%`;
      parts.bar.setAttribute("aria-valuenow", String(model.percent));
      parts.bar.hidden = model.bar === false;
      parts.percent.hidden = model.bar === false;
      parts.reload.hidden = !model.failed;
      if (root.style.display === "none") {
        root.style.display = "flex";
        // Not on a button: a key already on its way down would leave the match.
        root.focus();
      }
    },
    hide() {
      if (!root || root.style.display === "none") return;
      root.style.display = "none";
      document.getElementById("game")?.focus();
    },
  };
}

/** The page to go to when leaving a match: the same game, without the match. */
export function leaveMatchUrl(href: string): string {
  const url = new URL(href);
  for (const key of ["match", "join", "relay", "token", "spectate", "t"]) url.searchParams.delete(key);
  return url.toString();
}
