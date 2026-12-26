/**
 * What the game hears: turns cues, shots, deaths, terrain edits and disasters into sounds on `AudioEngine`. Every
 * sound is synthesized (`sounds.ts`). The AudioContext boots on the first click or key, and the whole thing is a
 * silent no-op where there is no WebAudio.
 */
import { type DamageType, UNITS } from "@faultline/content";
import { EntityType } from "@faultline/sim";
import { blastSize, type Death, DeathWatcher, damageTypeOf } from "../render/combat-fx-events.ts";
import { BlastSize } from "../render/combat-fx-sim.ts";
import { AudioEngine, type PlayOptions } from "./engine.ts";
import { Intensity, type Listener, place } from "./mix.ts";
import type { SoundId } from "./sounds.ts";

export type GameSfxKind =
  | "uiClick"
  | "select"
  | "orderAck"
  | "attackOrder"
  | "buildStart"
  | "buildComplete"
  | "deny"
  | "noSupply"
  | "powerCast"
  | "telegraphWarning"
  | "disasterWarning"
  | "cpCapture"
  | "victory"
  | "defeat";

export const GAME_SFX_THROTTLE_MS: Readonly<Record<GameSfxKind, number>> = {
  uiClick: 40,
  select: 90,
  orderAck: 80,
  attackOrder: 80,
  buildStart: 80,
  buildComplete: 120,
  deny: 150,
  noSupply: 250,
  powerCast: 150,
  telegraphWarning: 400,
  disasterWarning: 2000,
  cpCapture: 250,
  victory: 500,
  defeat: 500,
};

/** How often one battlefield sound may start; anything faster only adds mud. */
const FIELD_THROTTLE_MS: Partial<Record<SoundId, number>> = {
  rifle: 55,
  autogun: 90,
  rocket: 150,
  cannon: 140,
  artillery: 300,
  energy: 100,
  acid: 80,
  turret: 120,
  hitBullet: 70,
  hitBlast: 110,
  hitEnergy: 100,
  hitAcid: 100,
  dieInfantry: 70,
  dieVehicle: 110,
  dieHeavy: 160,
  dieBuilding: 180,
  dieHub: 400,
  raise: 180,
  lower: 180,
  ramp: 180,
};

const IMPACTS: Readonly<Record<DamageType, SoundId>> = {
  ballistic: "hitBullet",
  explosive: "hitBlast",
  energy: "hitEnergy",
  acid: "hitAcid",
};

const DEATHS: Readonly<Record<BlastSize, SoundId>> = {
  [BlastSize.Infantry]: "dieInfantry",
  [BlastSize.Vehicle]: "dieVehicle",
  [BlastSize.Heavy]: "dieHeavy",
  [BlastSize.Building]: "dieBuilding",
  [BlastSize.Hub]: "dieHub",
};

const STRIKES: Readonly<Record<string, SoundId>> = {
  earthquake: "quake",
  meteor_shower: "meteor",
  volcano: "eruption",
  flash_flood: "flood",
  sandstorm: "sandstorm",
};

/** A match whose tick has not moved for this long is paused or stalled: its guns are silent. */
const STILL_MS = 300;

export function weaponSound(type: number, def: number): SoundId {
  if (type !== EntityType.Unit && type !== EntityType.Dozer) return "turret";
  const unit = UNITS[def];
  if (!unit) return "rifle";
  if (unit.role === "artillery" || unit.role === "super") return "artillery";
  const damage = damageTypeOf(type, def);
  if (damage === "energy") return "energy";
  if (damage === "acid") return "acid";
  if (damage === "explosive") return unit.armor === "infantry" ? "rocket" : "cannon";
  return unit.armor === "infantry" ? "rifle" : "autogun";
}

export interface GameSfxLevels {
  masterVolume?: number;
  sfxVolume?: number;
  ambientVolume?: number;
  muted?: boolean;
}

/** One frame's view of the match. */
export interface AudioFrame {
  dt: number;
  nowMs: number;
  listener: Listener;
  /** The unfiltered snapshot being drawn, for deaths. */
  all: Int32Array;
  /** Whether the player is watching an entity. */
  sees: (owner: number, x: number, z: number) => boolean;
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
  private _ambientVolume = 0.6;
  muted = false;

  private engine: AudioEngine | null = null;
  private listener: Listener = { x: 0, z: 0, yaw: 0, distance: 95 };
  private readonly lastPlayed = new Map<GameSfxKind | SoundId, number>();
  private readonly deaths = new DeathWatcher();
  private readonly intensity = new Intensity();
  private tick = -1;
  private tickAtMs = 0;
  private nowMs = 0;

  get masterVolume(): number {
    return this._masterVolume;
  }

  set masterVolume(value: number) {
    this.setLevels({ masterVolume: value });
  }

  get sfxVolume(): number {
    return this._sfxVolume;
  }

  set sfxVolume(value: number) {
    this.setLevels({ sfxVolume: value });
  }

  get ambientVolume(): number {
    return this._ambientVolume;
  }

  setLevels(levels: GameSfxLevels): void {
    if (levels.masterVolume !== undefined) {
      this._masterVolume = clampUnit(levels.masterVolume, this._masterVolume);
    }
    if (levels.sfxVolume !== undefined) {
      this._sfxVolume = clampUnit(levels.sfxVolume, this._sfxVolume);
    }
    if (levels.ambientVolume !== undefined) {
      this._ambientVolume = clampUnit(levels.ambientVolume, this._ambientVolume);
    }
    if (levels.muted !== undefined) {
      this.muted = levels.muted;
    }
    this.applyLevels();
  }

  private applyLevels(): void {
    this.engine?.setLevels({
      master: this.muted ? 0 : this._masterVolume,
      sfx: this._sfxVolume,
      ambient: this._ambientVolume,
    });
  }

  private ensureEngine(): AudioEngine | null {
    if (this.muted || this._masterVolume <= 0) return null;
    if (!this.engine) {
      const host = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
      const Ctor = host.AudioContext ?? host.webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.engine = new AudioEngine(new Ctor());
        this.applyLevels();
        this.engine.startLoops();
        this.engine.prewarm();
      } catch {
        return null;
      }
    }
    this.resume();
    return this.engine;
  }

  private resume(): void {
    const ctx = this.engine?.ctx as AudioContext | undefined;
    if (ctx?.state === "suspended") void ctx.resume()?.catch(() => {});
  }

  /**
   * Boots audio on the first gesture, as browsers require, silences a hidden tab, and answers a press on a command
   * button that is greyed out.
   */
  attach(doc: Document): void {
    const gesture = (): void => {
      this.ensureEngine();
    };
    doc.addEventListener(
      "pointerdown",
      (event) => {
        gesture();
        const button = (event.target as Element | null)?.closest?.("button");
        if (button?.disabled) this.play(button.dataset.lacks === "supply" ? "noSupply" : "deny");
      },
      true,
    );
    doc.addEventListener("keydown", gesture, true);
    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden) void (this.engine?.ctx as AudioContext | undefined)?.suspend?.()?.catch(() => {});
      else this.resume();
    });
  }

  private emit(id: SoundId, throttle: GameSfxKind | SoundId, interval: number, nowMs: number, options?: PlayOptions) {
    if (this.muted || this._masterVolume * this._sfxVolume <= 0) return false;
    const prev = this.lastPlayed.get(throttle) ?? Number.NEGATIVE_INFINITY;
    if (shouldThrottleSound(prev, nowMs, interval)) return false;
    const engine = this.ensureEngine();
    if (!engine) return false;
    try {
      if (!engine.play(id, options)) return false;
    } catch {
      return false;
    }
    this.lastPlayed.set(throttle, nowMs);
    return true;
  }

  /** A cue that is not anywhere on the map. Returns true when scheduled. */
  play(kind: GameSfxKind, nowMs: number = nowMilliseconds()): boolean {
    return this.emit(kind, kind, GAME_SFX_THROTTLE_MS[kind], nowMs);
  }

  /** A sound at a point on the ground, quieter and panned by where the camera looks. */
  playAt(id: SoundId, x: number, z: number, nowMs: number = nowMilliseconds(), gain = 1, delay = 0): boolean {
    const at = place(x, z, this.listener);
    if (!at) return false;
    return this.emit(id, id, FIELD_THROTTLE_MS[id] ?? 0, nowMs, {
      gain: at.gain * gain,
      pan: at.pan,
      rate: 0.92 + Math.random() * 0.16,
      delay,
    });
  }

  /** A visible shot leaving its weapon at (x, z). */
  shot(type: number, def: number, x: number, z: number): void {
    // Judged by the last frame's clock, not this instant's: a slow frame is not a paused match.
    if (this.nowMs - this.tickAtMs > STILL_MS) return;
    const near = place(x, z, this.listener);
    if (near) this.intensity.add(0.012 * near.gain);
    this.playAt(weaponSound(type, def), x, z, nowMilliseconds());
  }

  /** A shot landing at (x, z). A shell is rare and matters: rifle fire and rockets do not crowd it out. */
  impact(type: number, def: number, x: number, z: number, shell: boolean): void {
    const id = IMPACTS[damageTypeOf(type, def)];
    const at = shell ? place(x, z, this.listener) : null;
    if (!shell) this.playAt(id, x, z);
    else if (at) this.emit(id, id, 0, nowMilliseconds(), { gain: Math.min(1, at.gain * 1.3), pan: at.pan });
  }

  frame(frame: AudioFrame): void {
    this.listener = frame.listener;
    this.nowMs = frame.nowMs;
    const tick = frame.all[0] as number;
    if (tick !== this.tick) {
      this.tick = tick;
      this.tickAtMs = frame.nowMs;
    }
    this.deaths.observe(frame.all, frame.sees, this.die);
    this.engine?.setIntensity(this.intensity.update(frame.dt));
  }

  private readonly die = (death: Readonly<Death>): void => {
    const size = blastSize(death.type, death.def);
    // A structure whose time ran out only crumbles.
    this.playAt(DEATHS[size], death.x, death.z, this.nowMs, death.expired ? 0.35 : 1);
    const near = death.expired ? null : place(death.x, death.z, this.listener);
    if (near) this.intensity.add(0.07 * near.gain);
  };

  /**
   * A terrain edit: the player's own is always heard, at least a little; others only as far as the view reaches.
   * A refused edit says why.
   */
  terraform(edit: { ok: boolean; reason: string; delta: number; x: number; z: number; mine: boolean }): void {
    if (!edit.ok) {
      if (edit.mine) this.play(edit.reason === "insufficient_supply" ? "noSupply" : "deny");
      return;
    }
    const id: SoundId = edit.delta > 0 ? "raise" : edit.delta < 0 ? "lower" : "ramp";
    if (!edit.mine) {
      this.playAt(id, edit.x, edit.z);
      return;
    }
    const at = place(edit.x, edit.z, this.listener);
    const now = nowMilliseconds();
    this.emit(id, id, FIELD_THROTTLE_MS[id] ?? 0, now, { gain: Math.max(0.5, at?.gain ?? 0), pan: at?.pan ?? 0 });
  }

  disaster(phase: "warning" | "active" | "ended", disasterId: string): void {
    if (phase === "warning") {
      this.play("disasterWarning");
      return;
    }
    const id = STRIKES[disasterId];
    if (phase === "active" && id) this.emit(id, id, 1000, nowMilliseconds());
  }

  /** Drops what is sounding and forgets the field: for a catch-up, seek or rejoin. */
  clear(): void {
    this.deaths.reset();
    this.intensity.value = 0;
    this.engine?.setIntensity(0);
    this.engine?.stopAll();
  }
}
