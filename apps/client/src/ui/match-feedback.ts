/**
 * The in-match messages: alert toasts (click or Space jumps there), the high-ground readout, and the
 * numbers for the end screen. `game.ts` feeds it; everything it decides lives in the modules it uses.
 */
import { UI } from "@faultline/art-tokens";
import type { MatchStatePayload, SimEvent } from "@faultline/sim";
import { type Alert, AlertTracker, type EnemyCast, enemyPowerAlert } from "./alerts.ts";
import { fightHeights, type HeightGrid, heightReadout, selectionHeight } from "./high-ground.ts";
import { type MatchStats, MatchStatsCollector } from "./match-stats.ts";
import { TOP_STACK_ORDER, topStack } from "./top-stack.ts";

const ALERT_MS = 5000;
const MAX_ALERTS = 3;
const READOUT_INTERVAL_MS = 150;

export interface MatchFeedbackOptions {
  localPlayer: number;
  isSpectator: boolean;
  onJump: (wx: number, wz: number) => void;
}

export interface FeedbackFrame {
  now: number;
  /** The latest snapshot as the sim sent it (the player's own entities and the end-screen counts). */
  all: Int32Array;
  /** The same through fog of war: what the player may be told about the enemy. */
  shown: Int32Array;
  state: MatchStatePayload | null;
  grid: HeightGrid;
  selected: readonly number[];
  hover: readonly [number, number] | null;
}

const COLOR = { danger: UI.danger, good: UI.ok, info: UI.accent } as const;

export class MatchFeedback {
  private readonly opts: MatchFeedbackOptions;
  private readonly tracker: AlertTracker;
  private readonly collector: MatchStatsCollector;
  private readonly root: HTMLDivElement;
  private readonly chip: HTMLDivElement;
  private lastPlace: readonly [number, number] | null = null;
  private lastReadoutMs = 0;

  constructor(opts: MatchFeedbackOptions) {
    this.opts = opts;
    this.tracker = new AlertTracker(opts.localPlayer);
    this.collector = new MatchStatsCollector(opts.localPlayer);

    this.root = document.createElement("div");
    this.root.id = "hud-alerts";
    this.root.setAttribute("role", "log");
    this.root.setAttribute("aria-live", "polite");
    Object.assign(this.root.style, {
      order: TOP_STACK_ORDER.alerts,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      gap: "6px",
      pointerEvents: "none",
      fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
    });

    this.chip = document.createElement("div");
    this.chip.id = "hud-height-readout";
    Object.assign(this.chip.style, {
      position: "fixed",
      left: "50%",
      bottom: "40px",
      transform: "translateX(-50%)",
      zIndex: "19",
      display: "none",
      padding: "5px 12px",
      borderRadius: "999px",
      background: "rgb(10 14 22 / 85%)",
      font: "700 13px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
      pointerEvents: "none",
      whiteSpace: "nowrap",
    });
    topStack().appendChild(this.root);
    document.body.appendChild(this.chip);

    window.addEventListener("keydown", (e) => {
      if (e.code !== "Space" || !this.lastPlace || e.target instanceof HTMLInputElement) return;
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      this.opts.onJump(this.lastPlace[0], this.lastPlace[1]);
    });
  }

  get stats(): MatchStats {
    return this.collector.stats;
  }

  get readoutElement(): HTMLElement {
    return this.chip;
  }

  events(events: readonly SimEvent[]): void {
    for (const ev of events) this.collector.event(ev);
  }

  /** Says what an enemy just cast, when the player may know of it. */
  enemyPower(cast: EnemyCast): void {
    if (this.opts.isSpectator) return;
    const alert = enemyPowerAlert(cast);
    if (alert) this.show(alert);
  }

  update(frame: FeedbackFrame): void {
    const { state, all, now } = frame;
    if (!state || this.opts.isSpectator) return;
    const myTeam = state.players.find((p) => p.slot === this.opts.localPlayer)?.team;
    if (state.outcome) {
      this.root.style.display = "none";
      this.chip.style.display = "none";
      return;
    }
    this.collector.observe(all, (owner) => state.players.find((p) => p.slot === owner)?.team === myTeam);
    for (const alert of this.tracker.update(state, all)) this.show(alert);

    if (now - this.lastReadoutMs < READOUT_INTERVAL_MS) return;
    this.lastReadoutMs = now;
    const { grid, hover } = frame;
    const readout = heightReadout(
      fightHeights(frame.shown, grid, this.opts.localPlayer),
      selectionHeight(all, grid, frame.selected),
      hover ? (grid.heights[hover[1] * grid.width + hover[0]] as number) : null,
    );
    this.chip.style.display = readout ? "block" : "none";
    if (!readout) return;
    this.chip.textContent = readout.text;
    this.chip.style.color = COLOR[readout.level];
    this.chip.style.border = `1px solid ${COLOR[readout.level]}`;
  }

  private show(alert: Alert): void {
    const { at } = alert;
    if (at) this.lastPlace = at;
    const toast = document.createElement("button");
    toast.type = "button";
    toast.dataset.alert = alert.kind;
    toast.textContent = at ? `${alert.text}  (Space: look)` : alert.text;
    Object.assign(toast.style, {
      padding: "6px 14px",
      maxWidth: "min(520px, calc(100vw - 32px))",
      borderRadius: "8px",
      border: `2px solid ${COLOR[alert.level]}`,
      background: "rgb(20 26 42 / 94%)",
      color: UI.text,
      font: "700 13px/1.3 inherit",
      cursor: at ? "pointer" : "default",
      pointerEvents: "auto",
    });
    if (at) toast.addEventListener("click", () => this.opts.onJump(at[0], at[1]));
    this.root.prepend(toast);
    while (this.root.childElementCount > MAX_ALERTS) this.root.lastElementChild?.remove();
    setTimeout(() => toast.remove(), ALERT_MS);
  }
}
