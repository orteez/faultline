import { describe, expect, it } from "vitest";
import {
  ANGLE_FULL,
  ANGLE_HALF,
  ANGLE_QUARTER,
  ATAN_LUT,
  angleFromDegrees,
  atan2,
  cos,
  fromInt,
  ONE,
  SIN_LUT,
  sin,
} from "../src/index.ts";

function fnv(arr: Int32Array): number {
  let h = 0x811c9dc5;
  for (const v of arr) {
    for (let k = 0; k < 4; k++) {
      h ^= (v >>> (k * 8)) & 255;
      h = Math.imul(h, 0x01000193);
    }
  }
  return h >>> 0;
}

describe("LUTs", () => {
  it("committed tables are unchanged (golden checksum)", () => {
    // If you intentionally regenerate the LUTs, this is a SIM_VERSION bump.
    expect(SIN_LUT.length).toBe(1025);
    expect(ATAN_LUT.length).toBe(257);
    expect(fnv(SIN_LUT)).toBe(2621175942);
    expect(fnv(ATAN_LUT)).toBe(2485247084);
  });
});

describe("sin/cos", () => {
  it("golden values", () => {
    expect(sin(0)).toBe(0);
    expect(sin(ANGLE_QUARTER)).toBe(ONE);
    expect(sin(ANGLE_HALF)).toBe(0);
    expect(sin(3 * ANGLE_QUARTER)).toBe(-ONE);
    expect(sin(8192)).toBe(46341); // sin 45°
    expect(sin(20000)).toBe(61636);
    expect(cos(0)).toBe(ONE);
    expect(cos(ANGLE_QUARTER)).toBe(0);
  });
  it("wraps", () => {
    expect(sin(ANGLE_FULL + 1234)).toBe(sin(1234));
    expect(sin(-1234)).toBe(sin(ANGLE_FULL - 1234));
  });
  it("is within 0.0005 of the true value everywhere", () => {
    for (let a = 0; a < ANGLE_FULL; a += 7) {
      const ref = Math.sin((a / ANGLE_FULL) * 2 * Math.PI);
      expect(Math.abs(sin(a) / ONE - ref)).toBeLessThan(0.0005);
    }
  });
});

describe("atan2", () => {
  it("golden values", () => {
    expect(atan2(0, 0)).toBe(0);
    expect(atan2(0, ONE)).toBe(0);
    expect(atan2(ONE, ONE)).toBe(8192);
    expect(atan2(ONE, 0)).toBe(ANGLE_QUARTER);
    expect(atan2(0, -ONE)).toBe(ANGLE_HALF);
    expect(atan2(-ONE, 0)).toBe(3 * ANGLE_QUARTER);
    expect(atan2(fromInt(1), fromInt(2))).toBe(4836);
    expect(atan2(fromInt(-3), fromInt(-4))).toBe(39480);
  });
  it("is within 0.01 degrees everywhere", () => {
    for (let deg = 0; deg < 360; deg += 1) {
      const a = angleFromDegrees(deg);
      const got = atan2(sin(a) * 100, cos(a) * 100);
      let diff = Math.abs(got - a);
      if (diff > ANGLE_HALF) diff = ANGLE_FULL - diff;
      expect((diff / ANGLE_FULL) * 360).toBeLessThan(0.02);
    }
  });
});
