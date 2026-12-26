/** Mixing rules, pure: where a sound sits for the listener, how many may play, and how hot the fighting is. */
import type { VoiceGroup } from "./sounds.ts";

export interface Listener {
  /** The point on the ground the camera looks at. */
  x: number;
  z: number;
  yaw: number;
  /** Camera distance in metres: a wider view hears further. */
  distance: number;
}

export interface Placement {
  gain: number;
  /** -1 left .. 1 right. */
  pan: number;
}

/** Below this a sound is not worth a voice. */
export const AUDIBLE_GAIN = 0.04;
const MAX_PAN = 0.75;

/**
 * Full level near the middle of the view, falling off towards its edge and steeply beyond it. Zoomed out, everything
 * is a little quieter. Null when it would not be heard.
 */
export function place(x: number, z: number, listener: Listener): Placement | null {
  const dx = x - listener.x;
  const dz = z - listener.z;
  const radius = Math.max(20, listener.distance * 0.6);
  const beyond = Math.max(0, Math.hypot(dx, dz) - radius * 0.35) / radius;
  const zoom = Math.min(1, Math.max(0.55, 1.2 - listener.distance / 320));
  const gain = zoom / (1 + beyond * beyond * beyond * 2);
  if (!(gain >= AUDIBLE_GAIN)) return null;
  const right = dx * Math.cos(listener.yaw) - dz * Math.sin(listener.yaw);
  const pan = Math.min(MAX_PAN, Math.max(-MAX_PAN, right / (radius * 1.3)));
  return { gain, pan };
}

export const TOTAL_VOICES = 28;
export const GROUP_VOICES: Readonly<Record<VoiceGroup, number>> = {
  weapon: 9,
  impact: 6,
  death: 7,
  terrain: 3,
  ui: 4,
  alert: 5,
};
/** When every voice is taken, a sound may take one from a group of lower rank. */
const RANK: Readonly<Record<VoiceGroup, number>> = { impact: 0, weapon: 1, ui: 2, death: 3, terrain: 4, alert: 5 };

export interface Voice {
  group: VoiceGroup;
  loudness: number;
  /** Seconds, on the audio clock. */
  ends: number;
}

export class VoicePool<V extends Voice> {
  private live: V[] = [];

  get size(): number {
    return this.live.length;
  }

  countOf(group: VoiceGroup): number {
    return this.live.filter((v) => v.group === group).length;
  }

  /**
   * Takes `voice` if there is room, or if it can push out a quieter one. Returns false when refused; `evicted` is the
   * voice to stop.
   */
  admit(voice: V, now: number): { ok: boolean; evicted: V | null } {
    this.live = this.live.filter((v) => v.ends > now);
    let candidates: V[] | null = null;
    const same = this.live.filter((v) => v.group === voice.group);
    if (same.length >= GROUP_VOICES[voice.group]) candidates = same.filter((v) => v.loudness < voice.loudness);
    else if (this.live.length >= TOTAL_VOICES) candidates = this.live.filter((v) => RANK[v.group] < RANK[voice.group]);
    if (!candidates) {
      this.live.push(voice);
      return { ok: true, evicted: null };
    }
    let evicted: V | null = null;
    for (const v of candidates) {
      // The least important goes first, then the quietest.
      const order = evicted ? RANK[v.group] - RANK[evicted.group] || v.loudness - evicted.loudness : -1;
      if (order < 0) evicted = v;
    }
    if (!evicted) return { ok: false, evicted: null };
    this.live.splice(this.live.indexOf(evicted), 1, voice);
    return { ok: true, evicted };
  }

  clear(): V[] {
    const all = this.live;
    this.live = [];
    return all;
  }
}

/** 0..1 from recent fire and deaths near the view; falls back to quiet over a few seconds. */
export class Intensity {
  value = 0;

  add(amount: number): void {
    this.value = Math.min(1, this.value + Math.max(0, amount));
  }

  update(dt: number): number {
    if (dt > 0) this.value *= Math.exp(-dt / 3.5);
    if (this.value < 0.005) this.value = 0;
    return this.value;
  }
}
