/**
 * The WebAudio graph. Works on any `BaseAudioContext`, so an `OfflineAudioContext` can render it for level checks.
 *
 *   one-shots → sfx bus ┐
 *   loops → ambient bus ┴→ master → compressor → ceiling → speakers
 *
 * The compressor rides the level down when many sounds pile up; the ceiling is a soft clipper that cannot output a
 * sample above `CEILING`, whatever arrives.
 */
import { VoicePool } from "./mix.ts";
import { type LoopId, renderLoop, renderSound, SOUNDS, type SoundDef, type SoundId } from "./sounds.ts";

export const CEILING = 0.95;
/** The wave shaper maps [-DRIVE_RANGE, DRIVE_RANGE] onto its curve; its input is scaled down to fit. */
const DRIVE_RANGE = 4;

export interface PlayOptions {
  gain?: number;
  pan?: number;
  /** Playback rate, which shifts pitch. */
  rate?: number;
  /** Seconds from now. */
  delay?: number;
}

export interface EngineLevels {
  master: number;
  sfx: number;
  ambient: number;
}

interface LiveVoice {
  group: SoundDef["group"];
  loudness: number;
  ends: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
}

/** Linear up to the knee, then bends towards `CEILING` and never passes it. */
export function ceilingCurve(points = 2049): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(points);
  const knee = 0.7;
  for (let i = 0; i < points; i++) {
    const x = ((i / (points - 1)) * 2 - 1) * DRIVE_RANGE;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + (CEILING - knee) * Math.tanh((a - knee) / (CEILING - knee));
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

export class AudioEngine {
  readonly ctx: BaseAudioContext;
  private readonly master: GainNode;
  private readonly sfxBus: GainNode;
  private readonly ambientBus: GainNode;
  private readonly voices = new VoicePool<LiveVoice>();
  private readonly buffers = new Map<string, AudioBuffer>();
  private battle: GainNode | null = null;
  private looping = false;
  private nextVariant = 0;

  constructor(ctx: BaseAudioContext) {
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.sfxBus = ctx.createGain();
    this.ambientBus = ctx.createGain();
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 10;
    compressor.ratio.value = 8;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.2;
    // The compressor adds its own make-up gain; this takes most of it back.
    const trim = ctx.createGain();
    trim.gain.value = 0.8 / DRIVE_RANGE;
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = ceilingCurve();
    this.sfxBus.connect(this.master);
    this.ambientBus.connect(this.master);
    this.master.connect(compressor).connect(trim).connect(ceiling).connect(ctx.destination);
  }

  get voiceCount(): number {
    return this.voices.size;
  }

  setLevels({ master, sfx, ambient }: EngineLevels): void {
    this.master.gain.value = master;
    this.sfxBus.gain.value = sfx;
    this.ambientBus.gain.value = ambient;
  }

  /** Starts `id`, unless its voices are all taken by louder sounds. */
  play(id: SoundId, options: PlayOptions = {}): boolean {
    const { gain = 1, pan = 0, rate = 1, delay = 0 } = options;
    const def: SoundDef = SOUNDS[id];
    const variant = this.nextVariant++ % def.variants;
    const start = this.ctx.currentTime + delay;
    const source = this.ctx.createBufferSource();
    const level = this.ctx.createGain();
    const voice: LiveVoice = {
      group: def.group,
      loudness: def.peak * gain,
      ends: start + def.seconds / rate,
      source,
      gain: level,
    };
    const { ok, evicted } = this.voices.admit(voice, this.ctx.currentTime);
    if (!ok) return false;
    if (evicted) this.release(evicted);
    source.buffer = this.sound(id, variant);
    source.playbackRate.value = rate;
    level.gain.value = gain;
    source.connect(level);
    if (pan !== 0 && typeof this.ctx.createStereoPanner === "function") {
      const panner = this.ctx.createStereoPanner();
      panner.pan.value = pan;
      level.connect(panner).connect(this.sfxBus);
    } else {
      level.connect(this.sfxBus);
    }
    source.start(start);
    return true;
  }

  /**
   * Renders the one-shots ahead of their first use, one per timer tick, so that the first battle does not stall on
   * synthesis.
   */
  prewarm(): void {
    const queue = (Object.keys(SOUNDS) as SoundId[]).flatMap((id) =>
      Array.from({ length: SOUNDS[id].variants }, (_, variant) => [id, variant] as const),
    );
    const step = (): void => {
      const next = queue.shift();
      if (!next) return;
      this.sound(...next);
      setTimeout(step, 30);
    };
    setTimeout(step, 30);
  }

  /** Starts the ambient bed and the (silent) battle layer. */
  startLoops(): void {
    if (this.looping) return;
    this.looping = true;
    const start = (id: LoopId, into: AudioNode): void => {
      const source = this.ctx.createBufferSource();
      source.buffer = this.buffer(id, () => renderLoop(id, this.ctx.sampleRate));
      source.loop = true;
      source.connect(into);
      source.start();
    };
    const battle = this.ctx.createGain();
    battle.gain.value = 0;
    battle.connect(this.ambientBus);
    this.battle = battle;
    start("wind", this.ambientBus);
    start("battle", battle);
  }

  /** 0..1: how loud the battle layer is. */
  setIntensity(value: number): void {
    this.battle?.gain.setTargetAtTime(value, this.ctx.currentTime, 0.4);
  }

  /** Cuts every one-shot, as after a catch-up or seek. */
  stopAll(): void {
    for (const voice of this.voices.clear()) this.release(voice);
  }

  private release(voice: LiveVoice): void {
    const now = this.ctx.currentTime;
    voice.gain.gain.setTargetAtTime(0, now, 0.008);
    voice.source.stop(now + 0.05);
  }

  private sound(id: SoundId, variant: number): AudioBuffer {
    return this.buffer(`${id}:${variant}`, () => renderSound(id, this.ctx.sampleRate, variant));
  }

  private buffer(key: string, render: () => Float32Array): AudioBuffer {
    let buffer = this.buffers.get(key);
    if (!buffer) {
      const data = render();
      buffer = this.ctx.createBuffer(1, data.length, this.ctx.sampleRate);
      buffer.getChannelData(0).set(data);
      this.buffers.set(key, buffer);
    }
    return buffer;
  }
}
