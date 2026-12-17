/**
 * FL-004 acceptance: property tests (≥ 10k cases each) for the deterministic math.
 * Float references (Math.*) are fine here: this is test code, not the sim.
 *
 * Accuracy budget: LUT-based functions must be within 1/1024 of the float reference
 * (sin/cos/tan in value, atan2 in radians). Every output must be an int32, i.e. no
 * float ever escapes into simulation state.
 */
import { describe, expect, it } from "vitest";
import {
  ANGLE_FULL,
  ANGLE_MASK,
  ANGLE_QUARTER,
  atan2,
  cos,
  distance,
  distanceSq,
  FIXED_MAX,
  isqrt,
  isqrt32,
  length,
  lengthSq,
  mul,
  ONE,
  Rng,
  sin,
  sqrt,
  tan,
} from "../src/index.ts";

const CASES = 10_000;
const TOL = 1 / 1024;
const TAU = 2 * Math.PI;

function isInt32(v: number): boolean {
  return (v | 0) === v && !Object.is(v, -0);
}

/** Random int32 with a random magnitude, so tiny, medium and huge values all occur. */
function randFixed(rng: Rng): number {
  return (rng.nextU32() | 0) >> rng.nextRange(0, 32);
}

function angleDiffRad(a: number, b: number): number {
  let d = Math.abs(a - b) % TAU;
  if (d > Math.PI) d = TAU - d;
  return d;
}

describe("sin/cos LUT accuracy (exhaustive over all 65536 angles)", () => {
  it("max |error| ≤ 1/1024 and outputs are int32 in [-ONE, ONE]", () => {
    let maxErr = 0;
    for (let a = 0; a < ANGLE_FULL; a++) {
      const r = (a / ANGLE_FULL) * TAU;
      const s = sin(a);
      const c = cos(a);
      expect(isInt32(s) && isInt32(c)).toBe(true);
      expect(Math.abs(s) <= ONE && Math.abs(c) <= ONE).toBe(true);
      maxErr = Math.max(maxErr, Math.abs(s / ONE - Math.sin(r)), Math.abs(c / ONE - Math.cos(r)));
    }
    // Measured: ≈ 2.6e-5 (≈ 1.7 Q16.16 ulp), ~38x inside the budget.
    expect(maxErr).toBeLessThanOrEqual(TOL);
    expect(maxErr).toBeLessThan(4 / ONE);
  });
});

describe("trig properties (10k random angles)", () => {
  const rng = new Rng(0xf14004);
  it("sin/cos: periodic, odd/even, cos = sin shifted, sin² + cos² ≈ 1", () => {
    for (let i = 0; i < CASES; i++) {
      const a = rng.nextU32() | 0; // any int, incl. negative: angles wrap
      const w = a & ANGLE_MASK;
      expect(sin(a)).toBe(sin(w));
      expect(sin(a + ANGLE_FULL)).toBe(sin(a));
      expect(cos(a)).toBe(sin(a + ANGLE_QUARTER));
      // Odd up to 1 ulp: the interpolation floors (>> 6), which is not sign-symmetric.
      expect(Math.abs(sin(-a) + sin(a))).toBeLessThanOrEqual(1);
      expect(cos(-a)).toBe(cos(a));
      const s = sin(a);
      const c = cos(a);
      const unit = mul(s, s) + mul(c, c);
      expect(Math.abs(unit - ONE)).toBeLessThanOrEqual(8);
    }
  });
  it("tan: within 1/1024 for |angle| ≤ 60°, int32 everywhere", () => {
    let maxErr = 0;
    for (let i = 0; i < CASES; i++) {
      const a = rng.nextRange(-10922, 10923); // ±60°
      const t = tan(a);
      expect(isInt32(t)).toBe(true);
      maxErr = Math.max(maxErr, Math.abs(t / ONE - Math.tan((a / ANGLE_FULL) * TAU)));
      expect(isInt32(tan(rng.nextU32() | 0))).toBe(true);
    }
    expect(maxErr).toBeLessThanOrEqual(TOL);
  });
});

describe("atan2 (10k random pairs over all magnitudes)", () => {
  it("within 1/1024 rad of Math.atan2, result an angle in [0, 65536)", () => {
    const rng = new Rng(0xa7a2);
    let maxErr = 0;
    let checked = 0;
    while (checked < CASES) {
      const x = randFixed(rng);
      const y = randFixed(rng);
      const got = atan2(y, x);
      expect(Number.isInteger(got) && got >= 0 && got < ANGLE_FULL).toBe(true);
      if (x === 0 && y === 0) {
        expect(got).toBe(0);
        continue;
      }
      maxErr = Math.max(maxErr, angleDiffRad((got / ANGLE_FULL) * TAU, Math.atan2(y, x)));
      checked++;
    }
    // Measured: ≈ 1.5e-4 rad (≈ 1.6 angle units) worst case, at small integer inputs.
    expect(maxErr).toBeLessThanOrEqual(TOL);
  });
  it("is scale-invariant and respects quadrant symmetry", () => {
    const rng = new Rng(0xa7a3);
    for (let i = 0; i < CASES; i++) {
      const x = (rng.nextU32() | 0) >> 12;
      const y = (rng.nextU32() | 0) >> 12;
      if (x === 0 && y === 0) continue;
      const a = atan2(y, x);
      expect(atan2(y * 4, x * 4)).toBe(a); // ratio is identical
      expect(atan2(-y, x)).toBe((ANGLE_FULL - a) & ANGLE_MASK);
    }
  });
  it("round-trips sin/cos within 1/1024 rad", () => {
    const rng = new Rng(0xa7a4);
    for (let i = 0; i < CASES; i++) {
      const a = rng.nextRange(0, ANGLE_FULL);
      const back = atan2(sin(a), cos(a));
      let d = Math.abs(back - a);
      if (d > ANGLE_FULL / 2) d = ANGLE_FULL - d;
      expect((d / ANGLE_FULL) * TAU).toBeLessThanOrEqual(TOL);
    }
  });
});

describe("isqrt / isqrt32 / sqrt (10k cases)", () => {
  const rng = new Rng(0x5a87);
  it("isqrt32 is the exact floor sqrt for uint32", () => {
    for (let i = 0; i < CASES; i++) {
      const n = rng.nextU32() >>> rng.nextRange(0, 32);
      const r = isqrt32(n);
      expect(r * r <= n && (r + 1) * (r + 1) > n).toBe(true);
    }
  });
  it("isqrt is the exact floor sqrt for n < 2^53 (BigInt reference)", () => {
    for (let i = 0; i < CASES; i++) {
      // 53-bit integer with a random magnitude.
      const hi = rng.nextU32() >>> 11; // 21 bits
      const n = Math.floor((hi * 2 ** 32 + rng.nextU32()) / 2 ** rng.nextRange(0, 53));
      const r = BigInt(isqrt(n));
      const N = BigInt(n);
      expect(r * r <= N && (r + 1n) * (r + 1n) > N).toBe(true);
    }
  });
  it("fixed sqrt is floor(sqrt(a)) in Q16.16, within 1/1024 of float", () => {
    for (let i = 0; i < CASES; i++) {
      const a = (rng.nextU32() >>> 1) >>> rng.nextRange(0, 31);
      const s = sqrt(a);
      expect(isInt32(s)).toBe(true);
      const A = BigInt(a) << 16n;
      const S = BigInt(s);
      expect(S * S <= A && (S + 1n) * (S + 1n) > A).toBe(true);
      expect(Math.abs(s / ONE - Math.sqrt(a / ONE))).toBeLessThanOrEqual(TOL);
    }
  });
});

/** floor(sqrt(dx² + dy²)) via BigInt Newton iteration. */
function hypotRef(dx: number, dy: number): number {
  const n = BigInt(dx) * BigInt(dx) + BigInt(dy) * BigInt(dy);
  if (n === 0n) return 0;
  let x = BigInt(Math.floor(Math.sqrt(Number(n)))) + 2n;
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) break;
    x = y;
  }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return Number(x);
}

describe("length / distance / distanceSq (10k cases)", () => {
  const rng = new Rng(0xd157);
  it("length is exact floor for small deltas and close for large ones", () => {
    for (let i = 0; i < CASES; i++) {
      const dx = randFixed(rng);
      const dy = randFixed(rng);
      const got = length(dx, dy);
      const ref = hypotRef(dx, dy);
      if (ref > FIXED_MAX) continue; // length wraps beyond int32 (documented)
      expect(isInt32(got)).toBe(true);
      if (dx * dx + dy * dy < 2 ** 53) expect(got).toBe(ref);
      // Scaled path drops 8 bits per axis: error < 256 * (1 + sqrt 2) ulp.
      else expect(ref - got).toBeLessThanOrEqual(640);
    }
  });
  it("distance: exact below 1024 m, ≤ 2^-8 m error above, saturates, symmetric", () => {
    for (let i = 0; i < CASES; i++) {
      const ax = randFixed(rng);
      const ay = randFixed(rng);
      const bx = randFixed(rng);
      const by = randFixed(rng);
      const d = distance(ax, ay, bx, by);
      expect(isInt32(d) && d >= 0).toBe(true);
      expect(distance(bx, by, ax, ay)).toBe(d);
      expect(distance(ax, ay, ax, ay)).toBe(0);
      const dx = bx - ax;
      const dy = by - ay;
      const ref = Math.min(hypotRef(dx, dy), FIXED_MAX);
      if (Math.abs(dx) < 2 ** 26 && Math.abs(dy) < 2 ** 26) {
        expect(d).toBe(ref);
        if ((dx | 0) === dx && (dy | 0) === dy) expect(d).toBe(length(dx, dy));
      } else {
        expect(ref - d).toBeGreaterThanOrEqual(0);
        expect(ref - d).toBeLessThan(ONE / 256);
      }
    }
  });
  it("distance: exact on nearby points (common case)", () => {
    for (let i = 0; i < CASES; i++) {
      const ax = randFixed(rng) >> 4;
      const ay = randFixed(rng) >> 4;
      const bx = (ax + ((rng.nextU32() | 0) >> 8)) | 0;
      const by = (ay + ((rng.nextU32() | 0) >> 8)) | 0;
      expect(distance(ax, ay, bx, by)).toBe(hypotRef(bx - ax, by - ay));
    }
  });
  it("distanceSq: floor((dx² + dy²) / 2^16), saturating, never negative", () => {
    for (let i = 0; i < CASES; i++) {
      const ax = randFixed(rng);
      const ay = randFixed(rng);
      const bx = randFixed(rng);
      const by = randFixed(rng);
      const got = distanceSq(ax, ay, bx, by);
      const dx = BigInt(bx) - BigInt(ax);
      const dy = BigInt(by) - BigInt(ay);
      const exact = (dx * dx + dy * dy) >> 16n;
      const ref = exact > BigInt(FIXED_MAX) ? FIXED_MAX : Number(exact);
      expect(got).toBe(ref);
      expect(isInt32(got) && got >= 0).toBe(true);
      // Matches the wrapping lengthSq whenever nothing overflows (up to per-axis flooring).
      if (ref < FIXED_MAX / 4 && bx - ax === ((bx - ax) | 0) && by - ay === ((by - ay) | 0)) {
        const w = lengthSq((bx - ax) | 0, (by - ay) | 0);
        expect(ref - w).toBeGreaterThanOrEqual(0);
        expect(ref - w).toBeLessThanOrEqual(1);
      }
    }
  });
  it("distanceSq is monotone with distance (consistent range checks)", () => {
    for (let i = 0; i < CASES; i++) {
      const ax = randFixed(rng) >> 8;
      const ay = randFixed(rng) >> 8;
      const bx = (ax + ((rng.nextU32() | 0) >> 10)) | 0;
      const by = (ay + ((rng.nextU32() | 0) >> 10)) | 0;
      const cx = (ax + ((rng.nextU32() | 0) >> 10)) | 0;
      const cy = (ay + ((rng.nextU32() | 0) >> 10)) | 0;
      const d1 = distance(ax, ay, bx, by);
      const d2 = distance(ax, ay, cx, cy);
      const s1 = distanceSq(ax, ay, bx, by);
      const s2 = distanceSq(ax, ay, cx, cy);
      if (d1 < d2) expect(s1).toBeLessThanOrEqual(s2);
      if (d1 > d2) expect(s1).toBeGreaterThanOrEqual(s2);
    }
  });
});
