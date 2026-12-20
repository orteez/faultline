/**
 * Client-side replay serialization, validation, download helper, and compact playback control bar.
 * Format matches `faultline-golden@1` so recorded matches round-trip with `fl replay` and goldens.
 */
import { UI } from "@faultline/art-tokens";
import {
  HASH_INTERVAL_TICKS,
  type RecordedCheckpoint,
  type RecordedTurn,
  type ReplayDataPayload,
} from "@faultline/sim";

export const REPLAY_STORAGE_KEY = "faultline.replay.pending.v1";
export const REPLAY_FORMAT = "faultline-golden@1" as const;

export type ReplaySpeed = 0.5 | 1 | 2 | 4;
export const SPEED_OPTIONS: readonly ReplaySpeed[] = [0.5, 1, 2, 4];
const DEFAULT_TICK_HZ = 20;
const SHARE_FEEDBACK_MS = 1800;

export interface ClientReplayConfig {
  width: number;
  height: number;
  players: number;
  startingSupply?: number;
  chargeTerraform?: boolean;
  disasters?: "off" | "light" | "chaos";
}

export interface ClientReplayVersions {
  sim: number;
  protocol: number;
  content: number;
}

export interface ClientReplayDoc {
  format: typeof REPLAY_FORMAT;
  name: string;
  description: string;
  versions: ClientReplayVersions;
  seed: number;
  mode: string;
  config: ClientReplayConfig;
  ticks: number;
  hashInterval: number;
  commands: RecordedTurn[];
  checkpoints: RecordedCheckpoint[];
}

export interface ReplayBarOptions {
  totalTicks: number;
  initialPlaying?: boolean;
  initialSpeed?: ReplaySpeed;
  onTogglePlay: (playing: boolean) => void;
  onSpeedChange: (speed: ReplaySpeed) => void;
  onExit: () => void;
  onSeek?: (targetTick: number) => void;
  // biome-ignore lint/suspicious/noConfusingVoidType: allows sync void handlers alongside Promise<string | null>
  onShareReplay?: () => Promise<string | null> | void;
  isSpectator?: boolean;
}

/**
 * Parses a `?t=` URL time parameter into simulation ticks.
 * Supports `"8m30s"`, `"2m"`, `"90s"`, and raw integer ticks like `"1200"`, case-insensitively.
 * Returns `null` for empty, negative, malformed, or overflowing values.
 */
export function parseTimeParam(raw: string | null | undefined, tickHz = DEFAULT_TICK_HZ): number | null {
  if (typeof raw !== "string") return null;
  if (!Number.isFinite(tickHz) || tickHz <= 0) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const ticks = Number(trimmed);
    return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
  }

  const match = /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(trimmed);
  if (!match || (!match[1] && !match[2])) {
    return null;
  }
  const minutes = match[1] ? Number(match[1]) : 0;
  const seconds = match[2] ? Number(match[2]) : 0;
  if (!Number.isSafeInteger(minutes) || !Number.isSafeInteger(seconds)) {
    return null;
  }
  const ticks = Math.round((minutes * 60 + seconds) * tickHz);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
}

/** Formats a simulation tick count as `"MM:SS"`. */
export function formatTickTime(tick: number, tickHz = DEFAULT_TICK_HZ): string {
  const safeTick = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  const safeHz = Number.isFinite(tickHz) && tickHz > 0 ? tickHz : DEFAULT_TICK_HZ;
  const totalSeconds = Math.floor(safeTick / safeHz);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

function modeForPlayerCount(players: number): string {
  if (players === 2) return "1v1";
  if (players === 4) return "2v2";
  if (players === 6) return "3v3";
  return `${players}p`;
}

/** Converts a worker `replayData` payload into a `faultline-golden@1` JSON string. */
export function serializeClientReplay(data: ReplayDataPayload, name?: string): string {
  const seed = data.seed >>> 0;
  const doc: ClientReplayDoc = {
    format: REPLAY_FORMAT,
    name: name && name.length > 0 ? name : `match-${seed}`,
    description: "Recorded in Faultline browser client.",
    versions: {
      sim: data.simVersion,
      protocol: data.protocolVersion,
      content: data.contentVersion,
    },
    seed,
    mode: modeForPlayerCount(data.config.players),
    config: {
      width: data.config.width,
      height: data.config.height,
      players: data.config.players,
      startingSupply: data.config.startingSupply,
      chargeTerraform: data.config.chargeTerraform,
      ...(data.config.disasters !== undefined ? { disasters: data.config.disasters } : {}),
    },
    ticks: data.ticks,
    hashInterval: HASH_INTERVAL_TICKS,
    commands: data.commands.map((t) => ({ tick: t.tick, commands: t.commands.slice() })),
    checkpoints: data.checkpoints.map((c) => ({ tick: c.tick, hash: c.hash })),
  };
  return JSON.stringify(doc, null, 2);
}

/** Parses and validates a `faultline-golden@1` JSON string into a `ClientReplayDoc`. */
export function parseClientReplay(json: string): ClientReplayDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid replay JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid replay: root value must be a JSON object");
  }
  if (raw.format !== undefined && raw.format !== REPLAY_FORMAT) {
    throw new Error(`Invalid replay: unsupported format "${String(raw.format)}" (expected "${REPLAY_FORMAT}")`);
  }
  if (!isInt(raw.seed)) {
    throw new Error('Invalid replay: "seed" must be an integer');
  }
  if (!isRecord(raw.config)) {
    throw new Error('Invalid replay: "config" must be an object');
  }
  const cfg = raw.config;
  if (!isInt(cfg.width) || cfg.width <= 0 || !isInt(cfg.height) || cfg.height <= 0) {
    throw new Error('Invalid replay: "config.width" and "config.height" must be positive integers');
  }
  if (!isInt(cfg.players) || cfg.players < 1) {
    throw new Error('Invalid replay: "config.players" must be an integer >= 1');
  }
  if (cfg.startingSupply !== undefined && (!isInt(cfg.startingSupply) || cfg.startingSupply < 0)) {
    throw new Error('Invalid replay: "config.startingSupply" must be a non-negative integer');
  }
  if (cfg.chargeTerraform !== undefined && typeof cfg.chargeTerraform !== "boolean") {
    throw new Error('Invalid replay: "config.chargeTerraform" must be a boolean');
  }
  if (
    cfg.disasters !== undefined &&
    cfg.disasters !== "off" &&
    cfg.disasters !== "light" &&
    cfg.disasters !== "chaos"
  ) {
    throw new Error('Invalid replay: "config.disasters" must be "off", "light", or "chaos"');
  }
  if (!Array.isArray(raw.commands)) {
    throw new Error('Invalid replay: "commands" must be an array');
  }
  const commands: RecordedTurn[] = [];
  let lastTick = -1;
  for (const entry of raw.commands) {
    if (!isRecord(entry)) {
      throw new Error("Invalid replay: each turn entry must be an object");
    }
    if (!isInt(entry.tick) || entry.tick < 0) {
      throw new Error("Invalid replay: turn tick must be a non-negative integer");
    }
    if (entry.tick < lastTick) {
      throw new Error(`Invalid replay: commands must be sorted by tick (${entry.tick} after ${lastTick})`);
    }
    if (!Array.isArray(entry.commands)) {
      throw new Error(`Invalid replay: turn ${entry.tick} must have a commands array`);
    }
    commands.push({ tick: entry.tick, commands: entry.commands.slice() });
    lastTick = entry.tick;
  }

  const checkpoints: RecordedCheckpoint[] = [];
  let maxCheckpointTick = 0;
  if (raw.checkpoints !== undefined) {
    if (!Array.isArray(raw.checkpoints)) {
      throw new Error('Invalid replay: "checkpoints" must be an array');
    }
    for (const cp of raw.checkpoints) {
      if (!isRecord(cp) || !isInt(cp.tick) || cp.tick < 0 || !isInt(cp.hash)) {
        throw new Error("Invalid replay: each checkpoint must have integer tick (>= 0) and hash");
      }
      checkpoints.push({ tick: cp.tick, hash: cp.hash >>> 0 });
      if (cp.tick > maxCheckpointTick) maxCheckpointTick = cp.tick;
    }
  }

  let versions: ClientReplayVersions = { sim: 0, protocol: 0, content: 0 };
  if (raw.versions !== undefined) {
    if (
      !isRecord(raw.versions) ||
      !isInt(raw.versions.sim) ||
      !isInt(raw.versions.protocol) ||
      !isInt(raw.versions.content)
    ) {
      throw new Error('Invalid replay: "versions" must contain integer sim, protocol, and content fields');
    }
    versions = { sim: raw.versions.sim, protocol: raw.versions.protocol, content: raw.versions.content };
  }

  let ticks: number;
  if (raw.ticks !== undefined) {
    if (!isInt(raw.ticks) || raw.ticks < 0) {
      throw new Error('Invalid replay: "ticks" must be a non-negative integer');
    }
    ticks = raw.ticks;
  } else {
    ticks = Math.max(0, lastTick >= 0 ? lastTick + 1 : 0, maxCheckpointTick);
  }

  const hashInterval = isInt(raw.hashInterval) && raw.hashInterval > 0 ? raw.hashInterval : HASH_INTERVAL_TICKS;
  const config: ClientReplayConfig = {
    width: cfg.width,
    height: cfg.height,
    players: cfg.players,
    ...(cfg.startingSupply !== undefined ? { startingSupply: cfg.startingSupply } : {}),
    ...(cfg.chargeTerraform !== undefined ? { chargeTerraform: cfg.chargeTerraform } : {}),
    ...(cfg.disasters !== undefined ? { disasters: cfg.disasters } : {}),
  };

  return {
    format: REPLAY_FORMAT,
    name: typeof raw.name === "string" ? raw.name : `match-${raw.seed >>> 0}`,
    description: typeof raw.description === "string" ? raw.description : "",
    versions,
    seed: raw.seed >>> 0,
    mode: typeof raw.mode === "string" ? raw.mode : modeForPlayerCount(cfg.players),
    config,
    ticks,
    hashInterval,
    commands,
    checkpoints,
  };
}

/** Triggers a browser file download for a serialized replay JSON document. */
export function downloadReplayJson(filename: string, json: string): void {
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function makeButtonStyle(accentBorder: string, color: string): Partial<CSSStyleDeclaration> {
  return {
    appearance: "none",
    padding: "4px 9px",
    borderRadius: "4px",
    border: `1px solid ${accentBorder}`,
    background: UI.bg,
    color,
    font: "600 11px/1 system-ui, -apple-system, 'Segoe UI', sans-serif",
    cursor: "pointer",
    whiteSpace: "nowrap",
  };
}

/** Compact fixed top-center control bar displayed during in-browser replay playback or spectating. */
export class ReplayBar {
  private readonly opts: ReplayBarOptions;
  private readonly totalTicks: number;
  private readonly isSpectator: boolean;
  private readonly root: HTMLDivElement | null = null;
  private readonly progressFill: HTMLDivElement | null = null;
  private readonly seekInput: HTMLInputElement | null = null;
  private readonly tickLabel: HTMLSpanElement | null = null;
  private readonly playBtn: HTMLButtonElement | null = null;
  private readonly shareBtn: HTMLButtonElement | null = null;
  private readonly speedButtons = new Map<ReplaySpeed, HTMLButtonElement>();
  private readonly endDragHandler: (() => void) | null = null;
  private playing: boolean;
  private speed: ReplaySpeed;
  private isDraggingSeek = false;
  private shareFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: ReplayBarOptions) {
    this.opts = opts;
    this.totalTicks = Math.max(0, opts.totalTicks | 0);
    this.isSpectator = Boolean(opts.isSpectator);
    this.playing = opts.initialPlaying ?? true;
    this.speed = opts.initialSpeed ?? 1;

    if (typeof document === "undefined") {
      return;
    }

    const root = document.createElement("div");
    root.id = "replay-bar";
    Object.assign(root.style, {
      position: "fixed",
      top: "50px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "22",
      display: "flex",
      alignItems: "center",
      gap: "10px",
      padding: "6px 12px",
      borderRadius: "8px",
      background: `${UI.panel}f0`,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 4px 16px rgb(0 0 0 / 50%)",
      color: UI.text,
      fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
      pointerEvents: "auto",
      userSelect: "none",
    });
    this.root = root;

    const badge = document.createElement("span");
    badge.textContent = this.isSpectator ? "SPECTATOR" : "REPLAY";
    Object.assign(badge.style, {
      padding: "3px 6px",
      borderRadius: "4px",
      background: `${UI.accent}24`,
      border: `1px solid ${UI.accent}88`,
      color: UI.accent,
      font: "700 10px/1 system-ui, -apple-system, 'Segoe UI', sans-serif",
      letterSpacing: "0.08em",
    });
    root.appendChild(badge);

    if (this.opts.onSeek && !this.isSpectator) {
      const seekInput = document.createElement("input");
      seekInput.type = "range";
      seekInput.min = "0";
      seekInput.max = String(this.totalTicks);
      seekInput.step = "1";
      seekInput.value = "0";
      seekInput.setAttribute("aria-label", "Replay seek position");
      Object.assign(seekInput.style, {
        width: "160px",
        accentColor: UI.accent,
        cursor: "pointer",
      });
      const endDrag = (): void => {
        this.isDraggingSeek = false;
      };
      this.endDragHandler = endDrag;
      seekInput.addEventListener("pointerdown", () => {
        this.isDraggingSeek = true;
      });
      seekInput.addEventListener("pointerup", endDrag);
      seekInput.addEventListener("pointercancel", endDrag);
      seekInput.addEventListener("blur", endDrag);
      document.addEventListener("pointerup", endDrag);
      document.addEventListener("pointercancel", endDrag);
      seekInput.addEventListener("input", () => {
        if (this.disposed) return;
        const previewTick = this.clampTick(Number(seekInput.value));
        this.renderTickLabel(previewTick);
      });
      seekInput.addEventListener("change", () => {
        if (this.disposed) return;
        this.isDraggingSeek = false;
        const targetTick = this.clampTick(Number(seekInput.value));
        this.renderTickLabel(targetTick);
        this.opts.onSeek?.(targetTick);
      });
      root.appendChild(seekInput);
      this.seekInput = seekInput;
    } else if (!this.isSpectator) {
      const track = document.createElement("div");
      Object.assign(track.style, {
        width: "140px",
        height: "6px",
        borderRadius: "3px",
        background: UI.bg,
        border: `1px solid ${UI.panelBorder}`,
        overflow: "hidden",
      });
      const fill = document.createElement("div");
      Object.assign(fill.style, {
        width: "0%",
        height: "100%",
        background: UI.accent,
        transition: "width 80ms linear",
      });
      track.appendChild(fill);
      root.appendChild(track);
      this.progressFill = fill;
    }

    const tickLabel = document.createElement("span");
    Object.assign(tickLabel.style, {
      font: "600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace",
      color: UI.textDim,
      minWidth: "136px",
      textAlign: "right",
      whiteSpace: "nowrap",
    });
    root.appendChild(tickLabel);
    this.tickLabel = tickLabel;

    if (!this.isSpectator) {
      const playBtn = document.createElement("button");
      playBtn.type = "button";
      Object.assign(playBtn.style, makeButtonStyle(UI.panelBorder, UI.text));
      playBtn.addEventListener("click", () => {
        if (this.disposed) return;
        this.playing = !this.playing;
        this.renderPlayButton();
        this.opts.onTogglePlay(this.playing);
      });
      root.appendChild(playBtn);
      this.playBtn = playBtn;

      const speedGroup = document.createElement("div");
      Object.assign(speedGroup.style, {
        display: "flex",
        alignItems: "center",
        gap: "4px",
      });
      for (const s of SPEED_OPTIONS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = `${s}×`;
        btn.addEventListener("click", () => {
          if (this.disposed || this.speed === s) return;
          this.speed = s;
          this.renderSpeedButtons();
          this.opts.onSpeedChange(s);
        });
        speedGroup.appendChild(btn);
        this.speedButtons.set(s, btn);
      }
      root.appendChild(speedGroup);

      if (this.opts.onShareReplay) {
        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.textContent = "Share Link";
        Object.assign(shareBtn.style, makeButtonStyle(UI.panelBorder, UI.text));
        shareBtn.addEventListener("click", () => {
          if (this.disposed) return;
          const result = this.opts.onShareReplay?.();
          void Promise.resolve(result)
            .then((value) => {
              if (this.disposed) return;
              if (value === null) return;
              const feedback = typeof value === "string" ? "Copied!" : "Shared";
              this.showShareFeedback(feedback);
            })
            .catch(() => {
              // Ignore rejected share handlers; button stays at its default label.
            });
        });
        root.appendChild(shareBtn);
        this.shareBtn = shareBtn;
      }
    }

    const exitBtn = document.createElement("button");
    exitBtn.type = "button";
    exitBtn.textContent = this.isSpectator ? "Exit" : "Exit Replay";
    Object.assign(exitBtn.style, makeButtonStyle(`${UI.danger}99`, UI.danger));
    exitBtn.addEventListener("click", () => {
      if (this.disposed) return;
      this.opts.onExit();
    });
    root.appendChild(exitBtn);

    this.renderPlayButton();
    this.renderSpeedButtons();
    this.update(0);
    document.body.appendChild(root);
  }

  private clampTick(tick: number): number {
    if (!Number.isFinite(tick)) return 0;
    return Math.max(0, Math.min(this.totalTicks, Math.floor(tick)));
  }

  private renderTickLabel(tick: number): void {
    if (!this.tickLabel) return;
    if (this.isSpectator) {
      this.tickLabel.textContent = `${formatTickTime(tick)} (${tick})`;
      return;
    }
    this.tickLabel.textContent = `${formatTickTime(tick)} / ${formatTickTime(this.totalTicks)} (${tick}/${this.totalTicks})`;
  }

  private showShareFeedback(text: string): void {
    if (!this.shareBtn) return;
    if (this.shareFeedbackTimer !== null) {
      globalThis.clearTimeout(this.shareFeedbackTimer);
      this.shareFeedbackTimer = null;
    }
    this.shareBtn.textContent = text;
    this.shareBtn.style.borderColor = UI.accent;
    this.shareBtn.style.color = UI.accent;
    this.shareFeedbackTimer = globalThis.setTimeout(() => {
      this.shareFeedbackTimer = null;
      if (this.disposed || !this.shareBtn) return;
      this.shareBtn.textContent = "Share Link";
      this.shareBtn.style.borderColor = UI.panelBorder;
      this.shareBtn.style.color = UI.text;
    }, SHARE_FEEDBACK_MS);
  }

  private renderPlayButton(): void {
    if (!this.playBtn) return;
    this.playBtn.textContent = this.playing ? "Pause" : "Play";
    this.playBtn.style.borderColor = this.playing ? UI.accent : UI.panelBorder;
    this.playBtn.style.color = this.playing ? UI.accent : UI.text;
  }

  private renderSpeedButtons(): void {
    for (const [s, btn] of this.speedButtons) {
      const active = s === this.speed;
      Object.assign(btn.style, makeButtonStyle(active ? UI.accent : UI.panelBorder, active ? UI.accent : UI.textDim));
      btn.style.background = active ? `${UI.accent}22` : UI.bg;
    }
  }

  update(tick: number): void {
    if (this.disposed) return;
    const clamped = this.clampTick(tick);
    if (this.seekInput) {
      if (!this.isDraggingSeek) {
        this.seekInput.value = String(clamped);
        this.renderTickLabel(clamped);
      }
      return;
    }
    this.renderTickLabel(clamped);
    if (this.progressFill) {
      const pct = this.totalTicks > 0 ? Math.min(100, (clamped / this.totalTicks) * 100) : 0;
      this.progressFill.style.width = `${pct}%`;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.shareFeedbackTimer !== null) {
      globalThis.clearTimeout(this.shareFeedbackTimer);
      this.shareFeedbackTimer = null;
    }
    if (this.endDragHandler && typeof document !== "undefined") {
      document.removeEventListener("pointerup", this.endDragHandler);
      document.removeEventListener("pointercancel", this.endDragHandler);
    }
    this.root?.remove();
  }
}
