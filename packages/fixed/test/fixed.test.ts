import { describe, expect, it } from "vitest";
import {
  abs,
  clamp,
  div,
  FIXED_MAX,
  FIXED_MIN,
  floor,
  frac,
  fromInt,
  fromRatio,
  isqrt,
  isqrt32,
  length,
  lerp,
  mul,
  ONE,
  Rng,
  round,
  sqrt,
  toInt,
} from "../src/index.ts";

/** Reference implementation using BigInt (tests only). */
function mulRef(a: number, b: number): number {
  return Number(BigInt.asIntN(32, (BigInt(a) * BigInt(b)) >> 16n));
}

function divRef(a: number, b: number): number {
  const q = (BigInt(a) << 16n) / BigInt(b); // BigInt division truncates toward zero
  return Number(BigInt.asIntN(32, q));
}

describe("conversions", () => {
  it("fromInt/toInt round-trip", () => {
    for (const n of [0, 1, -1, 7, -7, 32767, -32768]) expect(toInt(fromInt(n))).toBe(n);
    expect(fromInt(1)).toBe(65536);
  });
  it("toInt floors toward -inf", () => {
    expect(toInt(fromRatio(3, 2))).toBe(1);
    expect(toInt(fromRatio(-3, 2))).toBe(-2);
  });
  it("round / floor / frac", () => {
    expect(round(fromRatio(3, 2))).toBe(2);
    expect(round(fromRatio(5, 4))).toBe(1);
    expect(floor(fromRatio(7, 4))).toBe(ONE);
    expect(frac(fromRatio(7, 4))).toBe(ONE * 0.75);
    expect(frac(fromRatio(-1, 4))).toBe(ONE * 0.75);
  });
});

describe("mul", () => {
  it("golden values", () => {
    expect(mul(fromInt(3), fromInt(4))).toBe(fromInt(12));
    expect(mul(fromRatio(1, 2), fromRatio(1, 2))).toBe(ONE / 4);
    expect(mul(fromInt(-3), fromRatio(1, 2))).toBe(fromRatio(-3, 2));
    expect(mul(1, 1)).toBe(0); // 2^-32 floors to 0
    expect(mul(-1, 1)).toBe(-1); // floor(-2^-32) = -2^-16
    expect(mul(FIXED_MAX, ONE)).toBe(FIXED_MAX);
    expect(mul(FIXED_MIN, ONE)).toBe(FIXED_MIN);
  });
  it("matches BigInt reference over 100k random pairs (incl. overflow wrap)", () => {
    const rng = new Rng(1);
    for (let i = 0; i < 100_000; i++) {
      const a = rng.nextU32() | 0;
      const b = i % 2 === 0 ? rng.nextU32() | 0 : (rng.nextU32() | 0) >> 12;
      expect(mul(a, b)).toBe(mulRef(a, b));
    }
  });
});

describe("div", () => {
  it("golden values", () => {
    expect(div(fromInt(1), fromInt(3))).toBe(21845);
    expect(div(fromInt(-1), fromInt(3))).toBe(-21845);
    expect(div(fromInt(10), fromInt(4))).toBe(fromRatio(5, 2));
    expect(div(ONE, 0)).toBe(FIXED_MAX);
    expect(div(-ONE, 0)).toBe(FIXED_MIN);
  });
  it("matches BigInt reference when the result fits in int32", () => {
    const rng = new Rng(2);
    let checked = 0;
    for (let i = 0; i < 100_000; i++) {
      const a = (rng.nextU32() | 0) >> rng.nextRange(0, 24);
      const b = (rng.nextU32() | 0) >> rng.nextRange(0, 28);
      if (b === 0) continue;
      const q = (BigInt(a) << 16n) / BigInt(b);
      if (q > 2147483647n || q < -2147483648n) continue;
      expect(div(a, b)).toBe(divRef(a, b));
      checked++;
    }
    expect(checked).toBeGreaterThan(50_000);
  });
});

describe("sqrt", () => {
  it("isqrt32 is exact floor sqrt", () => {
    const rng = new Rng(3);
    for (let i = 0; i < 20_000; i++) {
      const n = rng.nextU32();
      const r = isqrt32(n);
      expect(r * r).toBeLessThanOrEqual(n);
      expect((r + 1) * (r + 1)).toBeGreaterThan(n);
    }
    expect(isqrt32(0xffffffff)).toBe(65535);
  });
  it("isqrt is exact up to 2^53", () => {
    for (const n of [0, 1, 2, 3, 4, 2 ** 32, 2 ** 32 + 5, 2 ** 47 - 1, 2 ** 52 + 12345, 2 ** 53 - 1]) {
      const r = BigInt(isqrt(n));
      expect(r * r <= BigInt(n)).toBe(true);
      expect((r + 1n) * (r + 1n) > BigInt(n)).toBe(true);
    }
  });
  it("fixed sqrt golden values", () => {
    expect(sqrt(fromInt(9))).toBe(fromInt(3));
    expect(sqrt(fromInt(2))).toBe(92681); // 1.41421...
    expect(sqrt(ONE / 4)).toBe(ONE / 2);
    expect(sqrt(FIXED_MAX)).toBe(11863283); // sqrt(32768)
    expect(sqrt(-5)).toBe(0);
  });
  it("length", () => {
    expect(length(fromInt(3), fromInt(4))).toBe(fromInt(5));
    expect(length(fromInt(-3), fromInt(-4))).toBe(fromInt(5));
    // large inputs take the scaled path; accurate to within 2^-8 m
    const big = length(fromInt(10000), fromInt(10000));
    expect(Math.abs(big - Math.SQRT2 * 10000 * ONE)).toBeLessThan(512);
  });
});

describe("helpers", () => {
  it("clamp / lerp / abs", () => {
    expect(clamp(fromInt(9), 0, fromInt(7))).toBe(fromInt(7));
    expect(clamp(fromInt(-1), 0, fromInt(7))).toBe(0);
    expect(lerp(fromInt(10), fromInt(20), ONE / 2)).toBe(fromInt(15));
    expect(lerp(fromInt(10), fromInt(20), 0)).toBe(fromInt(10));
    expect(lerp(fromInt(10), fromInt(20), ONE)).toBe(fromInt(20));
    expect(abs(fromInt(-4))).toBe(fromInt(4));
  });
});
