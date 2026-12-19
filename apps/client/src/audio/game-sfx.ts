/**
 * Zero-asset procedural WebAudio synthesizer for Faultline gameplay SFX.
 * Lazily boots AudioContext on first audible play, fails silently in headless/SSR
 * environments, and throttles high-frequency cues so large battles never clip.
 */

export type GameSfxKind =
  | "orderAck"
  | "shot"
  | "explosion"
  | "buildStart"
  | "buildComplete"
  | "powerCast"
  | "telegraphWarning"
  | "cpCapture"
  | "victory"
  | "defeat"
  | "uiClick";

export const GAME_SFX_THROTTLE_MS: Readonly<Record<GameSfxKind, number>> = {
  orderAck: 80,
  shot: 90,
  explosion: 120,
  buildStart: 80,
  buildComplete: 120,
  powerCast: 150,
  telegraphWarning: 400,
  cpCapture: 250,
  victory: 500,
  defeat: 500,
  uiClick: 40,
};

export interface GameSfxLevels {
  masterVolume?: number;
  sfxVolume?: number;
  muted?: boolean;
}

/** Pure helper returning true when a cue played too recently to trigger again. */
export function shouldThrottleSound(lastPlayedMs: number, nowMs: number, minIntervalMs: number): boolean {
  if (minIntervalMs <= 0) return false;
  if (!Number.isFinite(lastPlayedMs)) return false;
  const elapsed = nowMs - lastPlayedMs;
  if (elapsed < 0) return false;
  return elapsed < minIntervalMs;
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function nowMilliseconds(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export class GameSfx {
  private _masterVolume = 0.7;
  private _sfxVolume = 0.8;
  muted = false;

  private ctx: AudioContext | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private readonly lastPlayed = new Map<GameSfxKind, number>();

  get masterVolume(): number {
    return this._masterVolume;
  }

  set masterVolume(value: number) {
    this._masterVolume = clampUnit(value, this._masterVolume);
  }

  get sfxVolume(): number {
    return this._sfxVolume;
  }

  set sfxVolume(value: number) {
    this._sfxVolume = clampUnit(value, this._sfxVolume);
  }

  setLevels(levels: GameSfxLevels): void {
    if (levels.masterVolume !== undefined) {
      this._masterVolume = clampUnit(levels.masterVolume, this._masterVolume);
    }
    if (levels.sfxVolume !== undefined) {
      this._sfxVolume = clampUnit(levels.sfxVolume, this._sfxVolume);
    }
    if (levels.muted !== undefined) {
      this.muted = levels.muted;
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.muted || this._masterVolume * this._sfxVolume <= 0) return null;
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        try {
          const maybePromise = this.ctx.resume();
          if (maybePromise && typeof maybePromise.catch === "function") {
            void maybePromise.catch(() => {});
          }
        } catch {
          // Ignore resume rejections in restricted/headless contexts.
        }
      }
      return this.ctx;
    }
    if (typeof globalThis === "undefined") return null;
    const host = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = host.AudioContext ?? host.webkitAudioContext;
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      if (ctx.state === "suspended") {
        try {
          const maybePromise = ctx.resume();
          if (maybePromise && typeof maybePromise.catch === "function") {
            void maybePromise.catch(() => {});
          }
        } catch {
          // Ignore resume rejections.
        }
      }
      this.ctx = ctx;
      this.noiseBuf = this.createNoiseBuffer(ctx);
      return ctx;
    } catch {
      return null;
    }
  }

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
    try {
      const len = Math.max(1, Math.floor(ctx.sampleRate * 0.5));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const ch = buf.getChannelData(0);
      let s = 0x51a7f3b9;
      for (let i = 0; i < len; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        ch[i] = s / 0x80000000 - 1;
      }
      return buf;
    } catch {
      return null;
    }
  }

  /** Plays a synthesized cue if not muted or throttled. Returns true when scheduled. */
  play(kind: GameSfxKind, nowMs: number = nowMilliseconds()): boolean {
    const level = this.muted ? 0 : this._masterVolume * this._sfxVolume;
    if (level <= 0) return false;

    const minInterval = GAME_SFX_THROTTLE_MS[kind];
    const prev = this.lastPlayed.get(kind) ?? Number.NEGATIVE_INFINITY;
    if (shouldThrottleSound(prev, nowMs, minInterval)) return false;

    const ctx = this.ensureContext();
    if (!ctx) return false;

    this.lastPlayed.set(kind, nowMs);
    try {
      this.synthesize(ctx, kind, ctx.currentTime, level);
      return true;
    } catch {
      return false;
    }
  }

  private tone(
    ctx: AudioContext,
    type: OscillatorType,
    startTime: number,
    duration: number,
    freqStart: number,
    freqEnd: number,
    peakGain: number,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freqStart), startTime);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), startTime + duration);
    }
    gain.gain.setValueAtTime(Math.max(0.0001, peakGain), startTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.015);
  }

  private noiseBurst(
    ctx: AudioContext,
    startTime: number,
    duration: number,
    filterType: BiquadFilterType,
    freqStart: number,
    freqEnd: number,
    q: number,
    peakGain: number,
  ): void {
    if (!this.noiseBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(Math.max(30, freqStart), startTime);
    if (freqEnd !== freqStart) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), startTime + duration);
    }
    filter.Q.setValueAtTime(q, startTime);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(0.0001, peakGain), startTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    src.connect(filter).connect(gain).connect(ctx.destination);
    src.start(startTime);
    src.stop(startTime + duration + 0.02);
  }

  private synthesize(ctx: AudioContext, kind: GameSfxKind, t: number, vol: number): void {
    switch (kind) {
      case "uiClick":
        this.tone(ctx, "triangle", t, 0.032, 1100, 620, 0.1 * vol);
        break;
      case "orderAck":
        this.tone(ctx, "sine", t, 0.055, 520, 620, 0.13 * vol);
        this.tone(ctx, "triangle", t + 0.04, 0.065, 780, 920, 0.11 * vol);
        break;
      case "shot":
        this.tone(ctx, "sine", t, 0.055, 680, 175, 0.12 * vol);
        this.noiseBurst(ctx, t, 0.065, "bandpass", 1800, 720, 1.1, 0.14 * vol);
        break;
      case "explosion":
        this.tone(ctx, "sine", t, 0.38, 120, 28, 0.32 * vol);
        this.tone(ctx, "triangle", t, 0.24, 92, 34, 0.18 * vol);
        this.noiseBurst(ctx, t, 0.42, "lowpass", 950, 140, 0.8, 0.28 * vol);
        break;
      case "buildStart":
        this.tone(ctx, "triangle", t, 0.08, 240, 110, 0.16 * vol);
        this.tone(ctx, "triangle", t + 0.075, 0.1, 320, 185, 0.14 * vol);
        this.noiseBurst(ctx, t, 0.09, "bandpass", 980, 540, 1.5, 0.08 * vol);
        break;
      case "buildComplete":
        this.tone(ctx, "sine", t, 0.14, 523.25, 523.25, 0.13 * vol);
        this.tone(ctx, "sine", t + 0.07, 0.16, 659.25, 659.25, 0.13 * vol);
        this.tone(ctx, "triangle", t + 0.14, 0.24, 783.99, 783.99, 0.15 * vol);
        break;
      case "powerCast":
        this.tone(ctx, "sawtooth", t, 0.34, 210, 840, 0.1 * vol);
        this.tone(ctx, "sine", t + 0.04, 0.38, 420, 1080, 0.14 * vol);
        this.noiseBurst(ctx, t, 0.32, "bandpass", 420, 2200, 2.2, 0.12 * vol);
        break;
      case "telegraphWarning":
        this.tone(ctx, "square", t, 0.11, 660, 620, 0.11 * vol);
        this.tone(ctx, "triangle", t + 0.16, 0.11, 495, 465, 0.12 * vol);
        this.tone(ctx, "square", t + 0.32, 0.13, 660, 600, 0.11 * vol);
        break;
      case "cpCapture":
        this.tone(ctx, "triangle", t, 0.22, 587.33, 587.33, 0.14 * vol);
        this.tone(ctx, "sine", t + 0.12, 0.38, 880, 880, 0.16 * vol);
        this.tone(ctx, "sine", t + 0.12, 0.38, 440, 440, 0.1 * vol);
        break;
      case "victory":
        this.tone(ctx, "triangle", t, 0.18, 523.25, 523.25, 0.15 * vol);
        this.tone(ctx, "triangle", t + 0.12, 0.18, 659.25, 659.25, 0.15 * vol);
        this.tone(ctx, "triangle", t + 0.24, 0.2, 783.99, 783.99, 0.16 * vol);
        this.tone(ctx, "sine", t + 0.36, 0.52, 1046.5, 1046.5, 0.18 * vol);
        break;
      case "defeat":
        this.tone(ctx, "triangle", t, 0.26, 440, 420, 0.14 * vol);
        this.tone(ctx, "triangle", t + 0.22, 0.28, 349.23, 330, 0.14 * vol);
        this.tone(ctx, "sine", t + 0.44, 0.5, 293.66, 261.63, 0.16 * vol);
        break;
    }
  }
}
