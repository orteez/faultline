/**
 * Deterministic trigonometry via generated lookup tables.
 *
 * Angles are integers in "binary angle" units: ANGLE_FULL (65536) === one full turn,
 * so wrapping is just `& 0xffff`. Results are Q16.16.
 */
import { div, type Fixed, ONE } from "./fixed.ts";
import { ATAN_LUT, ATAN_LUT_SIZE, SIN_LUT, SIN_LUT_SIZE } from "./lut.generated.ts";

/** Integer angle, 65536 per turn. */
export type Angle = number;

export const ANGLE_FULL = 65536;
export const ANGLE_HALF = 32768;
export const ANGLE_QUARTER = 16384;
export const ANGLE_MASK = 0xffff;

const SIN_SHIFT = 6; // 65536 / 1024 = 64 = 2^6
const SIN_FRAC_MASK = (1 << SIN_SHIFT) - 1;

if (SIN_LUT_SIZE << SIN_SHIFT !== ANGLE_FULL) throw new Error("sin LUT size mismatch");

/** sin(angle) in Q16.16, linearly interpolated between LUT entries. */
export function sin(angle: Angle): Fixed {
  const a = angle & ANGLE_MASK;
  const i = a >> SIN_SHIFT;
  const f = a & SIN_FRAC_MASK;
  const s0 = SIN_LUT[i];
  const s1 = SIN_LUT[i + 1];
  return (s0 + (((s1 - s0) * f) >> SIN_SHIFT)) | 0;
}

/** cos(angle) in Q16.16. */
export function cos(angle: Angle): Fixed {
  return sin((angle + ANGLE_QUARTER) | 0);
}

/**
 * atan2(y, x) → angle in [0, 65536). atan2(0, 0) === 0.
 * Octant reduction + 257-entry LUT with linear interpolation; max error < 0.01°.
 */
export function atan2(y: Fixed, x: Fixed): Angle {
  if (x === 0 && y === 0) return 0;
  // Use float64-exact magnitudes so FIXED_MIN does not overflow.
  const ax = x < 0 ? -x : x;
  const ay = y < 0 ? -y : y;
  const swap = ay > ax;
  const num = swap ? ax : ay;
  const den = swap ? ay : ax;
  // ratio in [0, ONE]; compute in float64-exact integers (num*ONE < 2^48).
  const ratio = Math.trunc((num * ONE) / den);
  const scaled = ratio * ATAN_LUT_SIZE; // ratio in units of 1/(ONE) → index * ONE
  const idx = Math.trunc(scaled / ONE);
  const f = scaled - idx * ONE; // [0, ONE)
  let t: number;
  if (idx >= ATAN_LUT_SIZE) {
    t = ATAN_LUT[ATAN_LUT_SIZE];
  } else {
    const a0 = ATAN_LUT[idx];
    const a1 = ATAN_LUT[idx + 1];
    t = a0 + Math.trunc(((a1 - a0) * f) / ONE);
  }
  // t is the angle within the first octant [0, 8192].
  if (swap) t = ANGLE_QUARTER - t;
  if (x < 0) t = ANGLE_HALF - t;
  if (y < 0) t = ANGLE_FULL - t;
  return t & ANGLE_MASK;
}

/** Degrees (integer) → angle units. */
export function angleFromDegrees(deg: number): Angle {
  return Math.trunc((deg * ANGLE_FULL) / 360) & ANGLE_MASK;
}

/** tan via sin/cos (saturates near the poles). */
export function tan(angle: Angle): Fixed {
  return div(sin(angle), cos(angle));
}
