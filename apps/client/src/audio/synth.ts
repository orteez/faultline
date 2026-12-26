/**
 * Small offline synthesis kit: every sound in the game is layered from these into a sample array. Pure (no WebAudio,
 * no DOM), so levels can be checked in Node, and seeded, so a sound is the same on every load.
 */

export type Wave = "sine" | "triangle" | "square" | "saw";
export type FilterKind = "lowpass" | "highpass" | "bandpass";

export interface Layer {
  /** Seconds from the start of the sound. */
  at?: number;
  /** Seconds. */
  dur: number;
  gain: number;
  /** Seconds to reach full gain. */
  attack?: number;
  /** How fast it dies away: higher is snappier. 0 holds level until the release. */
  decay?: number;
  /** Seconds of fade at the end. */
  release?: number;
}

export interface ToneLayer extends Layer {
  wave?: Wave;
  from: number;
  to?: number;
  /** Frequency modulation: rate in Hz and depth in Hz. */
  vibrato?: readonly [number, number];
}

export interface NoiseLayer extends Layer {
  filter?: FilterKind;
  from: number;
  to?: number;
  q?: number;
  /** Amplitude modulation rate in Hz, for rumbling and crackling; the depth is 0..1. */
  tremolo?: readonly [number, number];
}

export interface Canvas {
  readonly data: Float32Array;
  readonly rate: number;
  /** 0..1. */
  random: () => number;
}

/** mulberry32: audio only, never part of the simulation. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createCanvas(seconds: number, rate: number, seed: number): Canvas {
  return { data: new Float32Array(Math.max(1, Math.ceil(seconds * rate))), rate, random: seededRandom(seed) };
}

function envelope(t: number, layer: Layer): number {
  const { dur, attack = 0.002, decay = 5, release = Math.min(0.02, dur / 4) } = layer;
  const rise = t < attack ? t / attack : 1;
  const body = decay > 0 ? Math.exp((-decay * Math.max(0, t - attack)) / dur) : 1;
  const fall = t > dur - release ? Math.max(0, (dur - t) / release) : 1;
  return rise * body * fall;
}

/** Exponential glide from `from` to `to` over the layer. */
function glide(from: number, to: number, k: number): number {
  return from === to ? from : from * (to / from) ** k;
}

function span(c: Canvas, layer: Layer): [number, number] {
  const start = Math.floor((layer.at ?? 0) * c.rate);
  return [start, Math.min(c.data.length - start, Math.floor(layer.dur * c.rate))];
}

export function tone(c: Canvas, layer: ToneLayer): void {
  const { wave = "sine", from, to = from, gain, vibrato } = layer;
  const [start, n] = span(c, layer);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / c.rate;
    let f = glide(from, to, i / n);
    if (vibrato) f += Math.sin(2 * Math.PI * vibrato[0] * t) * vibrato[1];
    phase = (phase + f / c.rate) % 1;
    let s: number;
    if (wave === "sine") s = Math.sin(2 * Math.PI * phase);
    else if (wave === "triangle") s = 1 - 4 * Math.abs(phase - 0.5);
    else if (wave === "square") s = phase < 0.5 ? 0.7 : -0.7;
    else s = 2 * phase - 1;
    c.data[start + i] = (c.data[start + i] as number) + s * gain * envelope(t, layer);
  }
}

/** Filtered white noise. The filter is a biquad (RBJ cookbook) whose frequency glides with the layer. */
export function noise(c: Canvas, layer: NoiseLayer): void {
  const { filter = "lowpass", from, to = from, q = 0.8, gain, tremolo } = layer;
  const [start, n] = span(c, layer);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let a1 = 0;
  let a2 = 0;
  for (let i = 0; i < n; i++) {
    if (i % 32 === 0) {
      const f = Math.min(c.rate * 0.45, Math.max(20, glide(from, to, i / n)));
      const w = (2 * Math.PI * f) / c.rate;
      const cos = Math.cos(w);
      const alpha = Math.sin(w) / (2 * q);
      const a0 = 1 + alpha;
      if (filter === "lowpass") {
        b0 = (1 - cos) / 2 / a0;
        b1 = (1 - cos) / a0;
        b2 = b0;
      } else if (filter === "highpass") {
        b0 = (1 + cos) / 2 / a0;
        b1 = -(1 + cos) / a0;
        b2 = b0;
      } else {
        b0 = alpha / a0;
        b1 = 0;
        b2 = -b0;
      }
      a1 = (-2 * cos) / a0;
      a2 = (1 - alpha) / a0;
    }
    const x = c.random() * 2 - 1;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    const t = i / c.rate;
    let am = 1;
    if (tremolo) am = 1 - tremolo[1] * (0.5 - 0.5 * Math.cos(2 * Math.PI * tremolo[0] * t));
    c.data[start + i] = (c.data[start + i] as number) + y * gain * am * envelope(t, layer);
  }
}

/** Short random clicks: debris, gravel, crackle. */
export function grains(c: Canvas, layer: Layer & { count: number; from: number; to?: number }): void {
  const { at = 0, dur, count, from, to = from, gain } = layer;
  for (let k = 0; k < count; k++) {
    const u = (k + c.random()) / count;
    const f = from + (to - from) * c.random();
    noise(c, {
      at: at + u * dur,
      dur: 0.012 + c.random() * 0.03,
      gain: gain * (1 - u * 0.7) * (0.5 + c.random() * 0.5),
      filter: "bandpass",
      from: f,
      q: 1.4,
      decay: 4,
    });
  }
}

/** Soft saturation: makes a hit sound dense and loud without raising its peak. */
export function drive(c: Canvas, amount: number): void {
  for (let i = 0; i < c.data.length; i++) c.data[i] = Math.tanh((c.data[i] as number) * amount);
}

export function peakOf(data: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i] as number));
  return peak;
}

/** Scales to `peak` and fades the last few milliseconds, so that no sound ends on a click. */
export function finish(c: Canvas, peak: number): Float32Array {
  const found = peakOf(c.data);
  const scale = found > 0 ? peak / found : 0;
  const fade = Math.floor(c.rate * 0.006);
  const n = c.data.length;
  for (let i = 0; i < n; i++) {
    const tail = i >= n - fade ? (n - 1 - i) / fade : 1;
    c.data[i] = (c.data[i] as number) * scale * tail;
  }
  return c.data;
}
