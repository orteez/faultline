/**
 * The game's sound set, all synthesized here: no samples or music files. Each entry says how loud it is (`peak`),
 * which voice group limits it, and how to build it.
 */
import { type Canvas, createCanvas, drive, finish, grains, noise, tone } from "./synth.ts";

export type VoiceGroup = "weapon" | "impact" | "death" | "terrain" | "ui" | "alert";

export interface SoundDef {
  group: VoiceGroup;
  seconds: number;
  /** Peak sample value of the rendered buffer, before volume, distance and the limiter. */
  peak: number;
  /** Different takes of the same sound, so that volleys do not repeat one sample. */
  variants: number;
  build: (c: Canvas) => void;
}

const weapon = (seconds: number, peak: number, build: (c: Canvas) => void): SoundDef => ({
  group: "weapon",
  seconds,
  peak,
  variants: 3,
  build,
});
const impact = (seconds: number, peak: number, build: (c: Canvas) => void): SoundDef => ({
  group: "impact",
  seconds,
  peak,
  variants: 3,
  build,
});
const death = (seconds: number, peak: number, build: (c: Canvas) => void): SoundDef => ({
  group: "death",
  seconds,
  peak,
  variants: 2,
  build,
});
const one = (group: VoiceGroup, seconds: number, peak: number, build: (c: Canvas) => void): SoundDef => ({
  group,
  seconds,
  peak,
  variants: 1,
  build,
});

/** A bell-like note: a fundamental and two quieter partials. */
function chime(c: Canvas, at: number, freq: number, dur: number, gain: number): void {
  tone(c, { at, dur, gain, from: freq, decay: 4 });
  tone(c, { at, dur: dur * 0.7, gain: gain * 0.35, from: freq * 2, decay: 5 });
  tone(c, { at, dur: dur * 0.4, gain: gain * 0.18, from: freq * 3.01, decay: 6 });
}

/** A brassy note: two detuned saws over a triangle. */
function horn(c: Canvas, at: number, freq: number, dur: number, gain: number): void {
  const shape = { at, dur, attack: 0.03, decay: 1.5, release: 0.08 };
  tone(c, { ...shape, gain: gain * 0.4, wave: "saw", from: freq * 0.995 });
  tone(c, { ...shape, gain: gain * 0.4, wave: "saw", from: freq * 1.006 });
  tone(c, { ...shape, gain, wave: "triangle", from: freq });
}

export const SOUNDS = {
  // ------------------------------------------------------------ weapons: a crack, a body and a tail
  rifle: weapon(0.16, 0.3, (c) => {
    noise(c, { dur: 0.04, gain: 1, filter: "highpass", from: 2400, decay: 6 });
    noise(c, { dur: 0.11, gain: 0.7, filter: "bandpass", from: 1500, to: 600, q: 1, decay: 5 });
    tone(c, { dur: 0.07, gain: 0.6, wave: "triangle", from: 320, to: 110 });
    drive(c, 1.4);
  }),
  autogun: weapon(0.2, 0.28, (c) => {
    for (const at of [0, 0.055, 0.11]) {
      noise(c, { at, dur: 0.035, gain: 1, filter: "bandpass", from: 2600, to: 900, q: 0.9 });
      tone(c, { at, dur: 0.045, gain: 0.55, wave: "square", from: 210, to: 90 });
    }
  }),
  rocket: weapon(0.55, 0.34, (c) => {
    noise(c, { dur: 0.05, gain: 0.8, filter: "lowpass", from: 3000 });
    noise(c, { dur: 0.52, gain: 1, filter: "bandpass", from: 500, to: 2600, q: 1.3, attack: 0.04, decay: 2.5 });
    tone(c, { dur: 0.3, gain: 0.3, wave: "saw", from: 90, to: 200, attack: 0.03 });
  }),
  cannon: weapon(0.55, 0.48, (c) => {
    noise(c, { dur: 0.035, gain: 0.9, filter: "highpass", from: 1600 });
    tone(c, { dur: 0.3, gain: 1, from: 160, to: 38, decay: 4 });
    noise(c, { dur: 0.5, gain: 0.9, filter: "lowpass", from: 2200, to: 160, decay: 5 });
    drive(c, 1.8);
  }),
  artillery: weapon(1.1, 0.55, (c) => {
    noise(c, { dur: 0.05, gain: 0.9, filter: "highpass", from: 900 });
    tone(c, { dur: 0.6, gain: 1, from: 110, to: 26, decay: 4 });
    noise(c, { dur: 1.05, gain: 0.8, filter: "lowpass", from: 1100, to: 80, decay: 4, tremolo: [11, 0.35] });
    drive(c, 1.9);
  }),
  energy: weapon(0.3, 0.26, (c) => {
    tone(c, { dur: 0.26, gain: 0.8, wave: "saw", from: 1900, to: 240, decay: 4 });
    tone(c, { dur: 0.26, gain: 0.6, from: 960, to: 120, vibrato: [62, 90] });
    noise(c, { dur: 0.12, gain: 0.3, filter: "highpass", from: 4200 });
  }),
  acid: weapon(0.28, 0.28, (c) => {
    tone(c, { dur: 0.14, gain: 0.8, from: 240, to: 620, vibrato: [34, 90] });
    noise(c, { dur: 0.25, gain: 1, filter: "bandpass", from: 2600, to: 700, q: 3, attack: 0.012, decay: 3 });
    grains(c, { dur: 0.2, gain: 0.5, count: 7, from: 700, to: 2400 });
  }),
  turret: weapon(0.3, 0.36, (c) => {
    noise(c, { dur: 0.03, gain: 0.9, filter: "highpass", from: 2000 });
    tone(c, { dur: 0.18, gain: 1, wave: "square", from: 190, to: 55 });
    noise(c, { dur: 0.28, gain: 0.7, filter: "lowpass", from: 1600, to: 250 });
    tone(c, { at: 0.02, dur: 0.12, gain: 0.18, from: 1250, decay: 6 });
  }),

  // ------------------------------------------------------------ impacts
  hitBullet: impact(0.14, 0.18, (c) => {
    noise(c, { dur: 0.05, gain: 1, filter: "bandpass", from: 3200, to: 1400, q: 1.2 });
    noise(c, { dur: 0.12, gain: 0.5, filter: "lowpass", from: 700, to: 200 });
    tone(c, { dur: 0.09, gain: 0.3, from: 1700 + c.random() * 900, to: 900, decay: 6 });
  }),
  hitBlast: impact(0.5, 0.38, (c) => {
    tone(c, { dur: 0.22, gain: 1, from: 130, to: 40 });
    noise(c, { dur: 0.45, gain: 1, filter: "lowpass", from: 2600, to: 200 });
    grains(c, { at: 0.05, dur: 0.35, gain: 0.45, count: 9, from: 500, to: 2200 });
    drive(c, 1.5);
  }),
  hitEnergy: impact(0.22, 0.2, (c) => {
    noise(c, { dur: 0.2, gain: 1, filter: "bandpass", from: 5200, to: 1800, q: 2.5, tremolo: [70, 0.8] });
    tone(c, { dur: 0.12, gain: 0.5, wave: "square", from: 480, to: 90 });
  }),
  hitAcid: impact(0.4, 0.2, (c) => {
    noise(c, { dur: 0.38, gain: 0.8, filter: "highpass", from: 3000, to: 5000, decay: 3, tremolo: [23, 0.6] });
    noise(c, { dur: 0.09, gain: 1, filter: "lowpass", from: 900, to: 300 });
  }),

  // ------------------------------------------------------------ deaths
  dieInfantry: death(0.35, 0.34, (c) => {
    noise(c, { dur: 0.14, gain: 1, filter: "lowpass", from: 1200, to: 180 });
    tone(c, { dur: 0.22, gain: 0.8, wave: "triangle", from: 230 + c.random() * 60, to: 70 });
    grains(c, { at: 0.08, dur: 0.22, gain: 0.4, count: 5, from: 1800, to: 4000 });
  }),
  dieVehicle: death(1, 0.56, (c) => {
    noise(c, { dur: 0.05, gain: 0.8, filter: "highpass", from: 1800 });
    tone(c, { dur: 0.5, gain: 1, from: 140, to: 30, decay: 4 });
    noise(c, { dur: 0.95, gain: 0.9, filter: "lowpass", from: 2800, to: 120, decay: 4 });
    grains(c, { at: 0.1, dur: 0.75, gain: 0.5, count: 16, from: 600, to: 3200 });
    for (const f of [412, 637]) tone(c, { at: 0.12, dur: 0.4, gain: 0.12, from: f, to: f * 0.85, decay: 5 });
    drive(c, 1.7);
  }),
  dieHeavy: death(1.5, 0.64, (c) => {
    noise(c, { dur: 0.06, gain: 0.8, filter: "highpass", from: 1200 });
    tone(c, { dur: 0.8, gain: 1, from: 120, to: 24, decay: 3.5 });
    noise(c, { dur: 1.45, gain: 0.9, filter: "lowpass", from: 2400, to: 70, decay: 3.5 });
    tone(c, { at: 0.18, dur: 0.6, gain: 0.8, from: 90, to: 28 });
    noise(c, { at: 0.18, dur: 0.5, gain: 0.7, filter: "lowpass", from: 1600, to: 200 });
    grains(c, { at: 0.2, dur: 1.1, gain: 0.45, count: 24, from: 500, to: 2800 });
    drive(c, 1.9);
  }),
  dieBuilding: death(1.8, 0.62, (c) => {
    tone(c, { dur: 0.6, gain: 0.9, from: 100, to: 30, decay: 4 });
    noise(c, { dur: 1.75, gain: 0.9, filter: "lowpass", from: 1400, to: 90, decay: 2.5, tremolo: [13, 0.5] });
    grains(c, { dur: 1.5, gain: 0.7, count: 42, from: 300, to: 2000 });
    noise(c, { at: 0.55, dur: 0.6, gain: 0.6, filter: "lowpass", from: 600, to: 80 });
    drive(c, 1.6);
  }),
  dieHub: death(3, 0.7, (c) => {
    for (const [at, f] of [
      [0, 130],
      [0.35, 105],
      [0.8, 85],
    ] as const) {
      tone(c, { at, dur: 0.9, gain: 1, from: f, to: 24, decay: 4 });
      noise(c, { at, dur: 0.8, gain: 0.8, filter: "lowpass", from: 2400, to: 150 });
    }
    noise(c, { dur: 2.95, gain: 0.7, filter: "lowpass", from: 800, to: 50, decay: 2, tremolo: [9, 0.45] });
    grains(c, { at: 0.2, dur: 2.4, gain: 0.55, count: 60, from: 300, to: 2600 });
    drive(c, 1.9);
  }),

  // ------------------------------------------------------------ terrain: the ground itself
  raise: one("terrain", 1.1, 0.5, (c) => {
    tone(c, { dur: 1, gain: 0.9, from: 34, to: 92, attack: 0.08, decay: 1.5 });
    tone(c, { dur: 1, gain: 0.35, wave: "triangle", from: 68, to: 184, attack: 0.1, decay: 2, vibrato: [17, 6] });
    noise(c, {
      dur: 1,
      gain: 1,
      filter: "lowpass",
      from: 220,
      to: 900,
      attack: 0.12,
      decay: 1.2,
      tremolo: [19, 0.6],
    });
    grains(c, { at: 0.1, dur: 0.85, gain: 0.35, count: 22, from: 500, to: 1900 });
    tone(c, { at: 0.82, dur: 0.26, gain: 0.8, from: 95, to: 38 });
    drive(c, 1.4);
  }),
  lower: one("terrain", 1.1, 0.5, (c) => {
    tone(c, { dur: 0.3, gain: 1, from: 120, to: 36 });
    tone(c, { dur: 1.05, gain: 0.8, from: 86, to: 28, decay: 2 });
    noise(c, { dur: 1.05, gain: 1, filter: "lowpass", from: 950, to: 110, decay: 2, tremolo: [15, 0.55] });
    grains(c, { dur: 0.9, gain: 0.4, count: 26, from: 350, to: 1500 });
    drive(c, 1.5);
  }),
  ramp: one("terrain", 0.6, 0.42, (c) => {
    for (const [at, f] of [
      [0, 150],
      [0.13, 128],
      [0.27, 108],
    ] as const) {
      tone(c, { at, dur: 0.16, gain: 0.8, wave: "triangle", from: f, to: f * 0.5 });
      noise(c, { at, dur: 0.14, gain: 0.8, filter: "bandpass", from: 900, to: 450, q: 1.2 });
    }
  }),

  // ------------------------------------------------------------ alerts
  telegraphWarning: one("alert", 0.9, 0.34, (c) => {
    for (const at of [0, 0.3, 0.6]) {
      tone(c, { at, dur: 0.22, gain: 0.7, wave: "square", from: 740, to: 620, decay: 1.5 });
      tone(c, { at, dur: 0.22, gain: 0.5, wave: "triangle", from: 494, to: 415, decay: 1.5 });
    }
  }),
  disasterWarning: one("alert", 2.4, 0.42, (c) => {
    for (const at of [0, 1.2]) {
      const siren = { at, dur: 1.1, attack: 0.15, decay: 0.6, release: 0.25 };
      tone(c, { ...siren, gain: 0.5, wave: "saw", from: 300, to: 520 });
      tone(c, { ...siren, gain: 0.5, wave: "triangle", from: 451, to: 782 });
    }
    noise(c, { dur: 2.35, gain: 0.5, filter: "lowpass", from: 90, to: 160, decay: 0.5, attack: 0.4 });
  }),
  quake: one("alert", 3.5, 0.6, (c) => {
    tone(c, { dur: 3.3, gain: 0.8, from: 38, to: 30, attack: 0.3, decay: 1, vibrato: [7, 7] });
    noise(c, {
      dur: 3.45,
      gain: 1,
      filter: "lowpass",
      from: 320,
      to: 130,
      attack: 0.25,
      decay: 1.2,
      tremolo: [8, 0.7],
    });
    grains(c, { at: 0.2, dur: 3, gain: 0.5, count: 70, from: 250, to: 1400 });
    drive(c, 1.6);
  }),
  meteor: one("alert", 3, 0.6, (c) => {
    for (const at of [0, 0.7, 1.15, 1.9]) {
      noise(c, { at, dur: 0.35, gain: 0.35, filter: "bandpass", from: 3200, to: 500, q: 3, attack: 0.25, decay: 1 });
      tone(c, { at: at + 0.33, dur: 0.6, gain: 1, from: 120, to: 26 });
      noise(c, { at: at + 0.33, dur: 0.7, gain: 0.8, filter: "lowpass", from: 2200, to: 120 });
    }
    drive(c, 1.6);
  }),
  eruption: one("alert", 3.5, 0.62, (c) => {
    tone(c, { dur: 1.6, gain: 1, from: 90, to: 24, decay: 2.5 });
    noise(c, { dur: 3.4, gain: 1, filter: "lowpass", from: 1800, to: 130, decay: 2, tremolo: [10, 0.4] });
    noise(c, { at: 0.2, dur: 3, gain: 0.35, filter: "highpass", from: 3000, decay: 2, tremolo: [31, 0.8] });
    grains(c, { at: 0.4, dur: 2.8, gain: 0.55, count: 50, from: 300, to: 2000 });
    drive(c, 1.7);
  }),
  flood: one("alert", 3.5, 0.5, (c) => {
    noise(c, {
      dur: 3.45,
      gain: 1,
      filter: "lowpass",
      from: 300,
      to: 1800,
      attack: 0.9,
      decay: 1.2,
      tremolo: [3, 0.3],
    });
    noise(c, { at: 0.3, dur: 3, gain: 0.5, filter: "bandpass", from: 900, to: 2400, q: 1.5, attack: 0.7, decay: 1.5 });
    tone(c, { dur: 2.5, gain: 0.4, from: 55, to: 40, attack: 0.5, decay: 1.5 });
  }),
  sandstorm: one("alert", 3.5, 0.4, (c) => {
    noise(c, {
      dur: 3.45,
      gain: 1,
      filter: "bandpass",
      from: 500,
      to: 1500,
      q: 2.5,
      attack: 1,
      decay: 1,
      release: 0.8,
    });
    noise(c, { dur: 3.45, gain: 0.6, filter: "highpass", from: 3500, attack: 1.2, decay: 1, release: 0.8 });
  }),
  powerCast: one("alert", 0.9, 0.4, (c) => {
    tone(c, { dur: 0.45, gain: 0.5, wave: "saw", from: 110, to: 880, attack: 0.25, decay: 1 });
    noise(c, { dur: 0.45, gain: 0.7, filter: "bandpass", from: 300, to: 4200, q: 2, attack: 0.3, decay: 1 });
    tone(c, { at: 0.42, dur: 0.45, gain: 1, from: 190, to: 44 });
    chime(c, 0.42, 880, 0.45, 0.4);
  }),
  cpCapture: one("alert", 0.8, 0.3, (c) => {
    chime(c, 0, 587.33, 0.5, 0.8);
    chime(c, 0.13, 880, 0.66, 0.9);
  }),
  victory: one("alert", 2, 0.45, (c) => {
    horn(c, 0, 261.63, 0.22, 0.7);
    horn(c, 0.2, 329.63, 0.22, 0.7);
    horn(c, 0.4, 392, 0.26, 0.7);
    for (const f of [523.25, 659.25, 783.99]) horn(c, 0.66, f, 1.3, 0.45);
    tone(c, { at: 0.66, dur: 1, gain: 0.7, from: 80, to: 45 });
  }),
  defeat: one("alert", 2.2, 0.42, (c) => {
    horn(c, 0, 220, 0.5, 0.8);
    horn(c, 0.45, 196, 0.5, 0.8);
    horn(c, 0.9, 146.83, 1.25, 0.8);
    horn(c, 0.9, 174.61, 1.25, 0.5);
    tone(c, { at: 0.9, dur: 1.2, gain: 0.8, from: 62, to: 36, decay: 2 });
  }),

  // ------------------------------------------------------------ interface
  uiClick: one("ui", 0.05, 0.16, (c) => {
    tone(c, { dur: 0.045, gain: 1, wave: "triangle", from: 1150, to: 700 });
    noise(c, { dur: 0.012, gain: 0.4, filter: "highpass", from: 4000 });
  }),
  select: one("ui", 0.1, 0.18, (c) => {
    tone(c, { dur: 0.09, gain: 1, from: 920, to: 960, decay: 4 });
    tone(c, { dur: 0.05, gain: 0.4, wave: "triangle", from: 1840, decay: 5 });
  }),
  orderAck: one("ui", 0.16, 0.24, (c) => {
    tone(c, { dur: 0.07, gain: 1, from: 520, to: 600 });
    tone(c, { at: 0.06, dur: 0.09, gain: 0.8, wave: "triangle", from: 780, to: 900 });
  }),
  attackOrder: one("ui", 0.2, 0.28, (c) => {
    tone(c, { dur: 0.09, gain: 0.8, wave: "square", from: 330, to: 300 });
    tone(c, { at: 0.08, dur: 0.11, gain: 1, wave: "square", from: 247, to: 220 });
    noise(c, { dur: 0.05, gain: 0.5, filter: "bandpass", from: 1500 });
  }),
  buildStart: one("ui", 0.4, 0.3, (c) => {
    for (const at of [0, 0.11, 0.22]) {
      noise(c, { at, dur: 0.08, gain: 0.8, filter: "bandpass", from: 2200, to: 900, q: 1.5 });
      tone(c, { at, dur: 0.11, gain: 0.7, wave: "triangle", from: 260, to: 120 });
      tone(c, { at, dur: 0.1, gain: 0.2, from: 1320, decay: 6 });
    }
  }),
  buildComplete: one("ui", 0.6, 0.3, (c) => {
    chime(c, 0, 523.25, 0.28, 0.8);
    chime(c, 0.09, 659.25, 0.3, 0.8);
    chime(c, 0.18, 783.99, 0.42, 1);
  }),
  /** Refused for any reason but money. */
  deny: one("ui", 0.2, 0.26, (c) => {
    tone(c, { dur: 0.08, gain: 1, wave: "triangle", from: 180, to: 150 });
    tone(c, { at: 0.09, dur: 0.1, gain: 1, wave: "triangle", from: 150, to: 110 });
  }),
  noSupply: one("ui", 0.4, 0.3, (c) => {
    for (const at of [0, 0.14]) {
      tone(c, { at, dur: 0.11, gain: 0.7, wave: "square", from: 196, decay: 1 });
      tone(c, { at, dur: 0.11, gain: 0.7, wave: "square", from: 207.65, decay: 1 });
    }
    // An empty till.
    tone(c, { at: 0.26, dur: 0.12, gain: 0.4, from: 1500, to: 700 });
  }),
} satisfies Record<string, SoundDef>;

export type SoundId = keyof typeof SOUNDS;

export function renderSound(id: SoundId, rate: number, variant = 0): Float32Array {
  const def: SoundDef = SOUNDS[id];
  let seed = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) seed = Math.imul(seed ^ id.charCodeAt(i), 0x01000193);
  const canvas = createCanvas(def.seconds, rate, (seed + variant * 7919) >>> 0);
  def.build(canvas);
  return finish(canvas, def.peak);
}

// ---------------------------------------------------------------- ambient loops

export type LoopId = "wind" | "battle";

export const LOOP_PEAK: Readonly<Record<LoopId, number>> = { wind: 0.14, battle: 0.3 };

/** Joins the tail of `data` onto its head, so that a noise loop has no seam. Returns the shorter loop. */
function seamless(data: Float32Array, overlap: number): Float32Array {
  const n = data.length - overlap;
  const out = data.slice(0, n);
  for (let i = 0; i < overlap; i++) {
    const k = i / overlap;
    out[i] = (data[i] as number) * Math.sqrt(k) + (data[n + i] as number) * Math.sqrt(1 - k);
  }
  return out;
}

/** `wind` is the quiet bed under everything; `battle` is the drum layer that rises with the fighting. */
export function renderLoop(id: LoopId, rate: number): Float32Array {
  if (id === "wind") {
    const c = createCanvas(9, rate, 0x57494e44);
    const hold = { dur: 9, decay: 0, attack: 0.001, release: 0.001 };
    noise(c, { ...hold, gain: 1, filter: "lowpass", from: 420, q: 0.7, tremolo: [1 / 4, 0.55] });
    noise(c, { ...hold, gain: 0.25, filter: "bandpass", from: 1100, q: 3, tremolo: [3 / 8, 0.9] });
    const loop = seamless(c.data, rate);
    // Added after the join, in whole cycles of the 8 s loop.
    const drone: Canvas = { data: loop, rate, random: c.random };
    tone(drone, { ...hold, dur: 8, gain: 0.05, from: 55, release: 0 });
    tone(drone, { ...hold, dur: 8, gain: 0.025, from: 82.5, release: 0 });
    return finishLoop(loop, LOOP_PEAK.wind);
  }
  const c = createCanvas(4, rate, 0x44525559);
  const drum = (at: number, gain: number): void => {
    tone(c, { at, dur: 0.34, gain, from: 105, to: 44, decay: 4 });
    noise(c, { at, dur: 0.1, gain: gain * 0.35, filter: "lowpass", from: 900, to: 200 });
  };
  for (let beat = 0; beat < 8; beat++) {
    const at = beat * 0.5;
    drum(at, beat % 4 === 0 ? 1 : 0.65);
    noise(c, { at: at + 0.25, dur: 0.05, gain: 0.14, filter: "highpass", from: 5000 });
  }
  drum(1.75, 0.5);
  drum(3.625, 0.45);
  drum(3.75, 0.6);
  for (let bar = 0; bar < 2; bar++) {
    tone(c, { at: bar * 2, dur: 1.9, gain: 0.2, wave: "saw", from: bar === 0 ? 55 : 49, attack: 0.2, decay: 1 });
  }
  return finishLoop(c.data, LOOP_PEAK.battle);
}

/** Like `finish`, without the fade: a loop must not dip at its seam. */
function finishLoop(data: Float32Array, peak: number): Float32Array {
  let found = 0;
  for (let i = 0; i < data.length; i++) found = Math.max(found, Math.abs(data[i] as number));
  if (found > 0) for (let i = 0; i < data.length; i++) data[i] = ((data[i] as number) * peak) / found;
  return data;
}
