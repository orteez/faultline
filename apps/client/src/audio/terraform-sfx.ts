/**
 * Placeholder WebAudio terraform SFX (FL-036): zero-asset procedural earth thump,
 * ramp stone clack, and muted rejection buzz. Lazily boots AudioContext on first play.
 */
import { TERRAFORM_RAMP_DELTA } from "@faultline/sim";

export type TerraformSfxKind = "raise" | "lower" | "ramp" | "reject";

export function sfxKindForEvent(ok: boolean, delta: number): TerraformSfxKind {
  if (!ok) return "reject";
  if (delta === TERRAFORM_RAMP_DELTA) return "ramp";
  return delta > 0 ? "raise" : "lower";
}

export class TerraformSfx {
  muted = false;
  private ctx: AudioContext | null = null;
  private noiseBuf: AudioBuffer | null = null;

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
      return this.ctx;
    }
    const Ctor =
      typeof globalThis !== "undefined"
        ? ((globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
            .AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
      // 0.25 s white-noise buffer reused for dirt/gravel crunch layers.
      const len = Math.floor(this.ctx.sampleRate * 0.25);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const ch = buf.getChannelData(0);
      let s = 0x12345678;
      for (let i = 0; i < len; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        ch[i] = s / 0x80000000 - 1;
      }
      this.noiseBuf = buf;
      return this.ctx;
    } catch {
      return null;
    }
  }

  play(kind: TerraformSfxKind): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (kind === "reject") {
      // Muted double low-mid clunk.
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(190, now);
      osc.frequency.exponentialRampToValueAtTime(125, now + 0.09);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.12);
      return;
    }

    // Bass thump body.
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = kind === "ramp" ? "triangle" : "sine";
    const f0 = kind === "raise" ? 135 : kind === "lower" ? 105 : 165;
    const f1 = kind === "raise" ? 44 : kind === "lower" ? 34 : 68;
    const dur = kind === "ramp" ? 0.13 : 0.21;
    osc.frequency.setValueAtTime(f0, now);
    osc.frequency.exponentialRampToValueAtTime(f1, now + dur);
    gain.gain.setValueAtTime(0.28, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur + 0.02);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.03);

    // Filtered noise burst for earth/stone grit.
    if (this.noiseBuf) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(kind === "ramp" ? 900 : 480, now);
      filter.Q.setValueAtTime(1.2, now);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.14, now);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      src.connect(filter).connect(ng).connect(ctx.destination);
      src.start(now);
      src.stop(now + 0.15);
    }
  }
}
