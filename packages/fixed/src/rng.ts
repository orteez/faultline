/**
 * xoshiro128** PRNG on pure 32-bit integer ops (Math.imul, shifts) — identical on
 * every JS engine. Seeded via splitmix32. `fork(streamId)` derives an independent
 * stream without advancing the parent, so each sim system can own a stream and
 * adding a new system never perturbs existing ones.
 */
import type { Fixed } from "./fixed.ts";

/** splitmix32 step: returns [nextState, output]. */
function splitmix32(state: number): [number, number] {
  const s = (state + 0x9e3779b9) | 0;
  let z = s;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  z ^= z >>> 16;
  return [s, z >>> 0];
}

/** 32-bit avalanche hash (murmur3 finalizer). */
export function mix32(x: number): number {
  let z = x | 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) >>> 0;
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

export class Rng {
  /** Seed this generator was created from (used by fork). */
  readonly seed: number;
  private s0 = 0;
  private s1 = 0;
  private s2 = 0;
  private s3 = 0;

  constructor(seed: number) {
    this.seed = seed >>> 0;
    let st = this.seed;
    let out: number;
    [st, out] = splitmix32(st);
    this.s0 = out | 0;
    [st, out] = splitmix32(st);
    this.s1 = out | 0;
    [st, out] = splitmix32(st);
    this.s2 = out | 0;
    [st, out] = splitmix32(st);
    this.s3 = out | 0;
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  /** Uniform uint32. */
  nextU32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = this.s1 << 9;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform integer in [min, maxExclusive). Unbiased (rejection sampling). */
  nextRange(min: number, maxExclusive: number): number {
    const range = (maxExclusive - min) >>> 0;
    if (range === 0) throw new RangeError("nextRange: empty range");
    // Reject the low (2^32 mod range) values so the modulo is unbiased.
    const threshold = (0x100000000 - range) % range;
    for (;;) {
      const x = this.nextU32();
      if (x >= threshold) return (min + (x % range)) | 0;
    }
  }

  /** Uniform fixed in [0, ONE). */
  nextFixed(): Fixed {
    return this.nextU32() >>> 16;
  }

  /** true with probability num/den. */
  chance(num: number, den: number): boolean {
    return this.nextRange(0, den) < num;
  }

  /** Independent child stream. Does not advance this generator. */
  fork(streamId: number): Rng {
    return new Rng(mix32((this.seed ^ mix32((streamId + 0x632be5ab) | 0)) | 0));
  }

  /** Snapshot of the internal state (for save/reconnect). */
  getState(): [number, number, number, number] {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  setState(state: readonly [number, number, number, number]): void {
    this.s0 = state[0] | 0;
    this.s1 = state[1] | 0;
    this.s2 = state[2] | 0;
    this.s3 = state[3] | 0;
  }
}
