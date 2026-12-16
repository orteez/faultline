/**
 * Q16.16 fixed-point arithmetic stored in plain JS numbers that are always
 * int32 values (`x | 0`). 1.0 === ONE === 65536.
 *
 * Determinism contract: every function returns an int32 that is a pure function
 * of its int32 inputs. Where float64 arithmetic is used internally it is only
 * on integers whose magnitude is < 2^53, so the result is exact and identical
 * on every IEEE-754 engine. No libm calls (sin/cos/sqrt/pow) are ever made.
 *
 * Overflow wraps modulo 2^32 (like C int32), except `div` which saturates on
 * division by zero.
 */

/** A Q16.16 fixed-point number (int32). Branded only by convention. */
export type Fixed = number;

export const FRAC_BITS = 16;
export const ONE: Fixed = 1 << FRAC_BITS; // 65536
export const HALF: Fixed = ONE >> 1;
export const FIXED_MAX: Fixed = 0x7fffffff;
export const FIXED_MIN: Fixed = -0x80000000;
export const EPSILON: Fixed = 1;

/** Integer → fixed. Wraps for |n| >= 32768. */
export function fromInt(n: number): Fixed {
  return (n << FRAC_BITS) | 0;
}

/** Fixed → integer, rounding toward negative infinity. */
export function toInt(a: Fixed): number {
  return a >> FRAC_BITS;
}

/** Fixed → integer, rounding half toward +infinity (floor(a + 0.5)). */
export function round(a: Fixed): number {
  return (a + HALF) >> FRAC_BITS;
}

/** floor(a) as fixed. */
export function floor(a: Fixed): Fixed {
  return a & ~(ONE - 1);
}

/** Fractional part in [0, ONE). */
export function frac(a: Fixed): Fixed {
  return a & (ONE - 1);
}

/**
 * Exact ratio num/den as fixed (truncated toward zero). Handy for literals:
 * `fromRatio(3, 2)` === 1.5. Inputs are integers.
 */
export function fromRatio(num: number, den: number): Fixed {
  return div(fromInt(num), fromInt(den));
}

/** Build-time/UI helper only — never call from the simulation hot path. */
export function toFloat(a: Fixed): number {
  return a / ONE;
}

/**
 * float → fixed. For constants, tests and rendering only: the simulation must never
 * receive floats from outside. Truncates toward zero.
 */
export function fromFloatUnsafe(f: number): Fixed {
  return Math.trunc(f * ONE) | 0;
}

export function add(a: Fixed, b: Fixed): Fixed {
  return (a + b) | 0;
}

export function sub(a: Fixed, b: Fixed): Fixed {
  return (a - b) | 0;
}

export function neg(a: Fixed): Fixed {
  return -a | 0;
}

export function abs(a: Fixed): Fixed {
  return a < 0 ? -a | 0 : a;
}

export function min(a: Fixed, b: Fixed): Fixed {
  return a < b ? a : b;
}

export function max(a: Fixed, b: Fixed): Fixed {
  return a > b ? a : b;
}

export function clamp(a: Fixed, lo: Fixed, hi: Fixed): Fixed {
  return a < lo ? lo : a > hi ? hi : a;
}

/**
 * Exact (a * b) >> 16 with floor rounding, wrapped to int32.
 *
 * Split a = ah·2^16 + al (ah signed, al in [0, 65535]) and likewise b. Then
 *   (a·b) >> 16 = ah·bh·2^16 + ah·bl + al·bh + ((al·bl) >>> 16)
 * Every partial product is < 2^32 in magnitude, so it is exact in float64,
 * and the final `| 0` wraps modulo 2^32.
 */
export function mul(a: Fixed, b: Fixed): Fixed {
  const ah = a >> 16;
  const al = a & 0xffff;
  const bh = b >> 16;
  const bl = b & 0xffff;
  const hi = Math.imul(ah, bh) << 16;
  const mid = ah * bl + al * bh; // |mid| < 2^32, exact
  const lo = (al * bl) >>> 16;
  return (hi + mid + lo) | 0;
}

/**
 * (a << 16) / b truncated toward zero. The numerator is < 2^47 and IEEE division
 * is correctly rounded, so truncating the float quotient is exact for every
 * result that fits in int32. Division by zero saturates to FIXED_MAX/FIXED_MIN.
 */
export function div(a: Fixed, b: Fixed): Fixed {
  if (b === 0) return a >= 0 ? FIXED_MAX : FIXED_MIN;
  return Math.trunc((a * ONE) / b) | 0;
}

/** Multiply a fixed by an integer (wrapping). */
export function mulInt(a: Fixed, n: number): Fixed {
  return Math.imul(a, n);
}

/** Linear interpolation a + (b - a) * t, t in Q16.16 (usually [0, ONE]). */
export function lerp(a: Fixed, b: Fixed, t: Fixed): Fixed {
  return (a + mul((b - a) | 0, t)) | 0;
}

/**
 * Integer square root of a non-negative integer n < 2^53 (floor(sqrt(n))).
 * Bit-by-bit method; all intermediate values are exact integers.
 */
export function isqrt(n: number): number {
  if (n <= 0) return 0;
  if (n < 0x100000000) return isqrt32(n >>> 0);
  let rem = n;
  let res = 0;
  let bit = 2 ** 52;
  while (bit > rem) bit /= 4;
  while (bit >= 1) {
    if (rem >= res + bit) {
      rem -= res + bit;
      res = res / 2 + bit;
    } else {
      res = Math.floor(res / 2);
    }
    bit /= 4;
  }
  return res;
}

/** floor(sqrt(n)) for n in [0, 2^32), pure uint32 ops. */
export function isqrt32(n: number): number {
  let rem = n >>> 0;
  let res = 0;
  let bit = 1 << 30;
  while (bit > rem) bit >>>= 2;
  while (bit !== 0) {
    const t = (res + bit) >>> 0;
    if (rem >= t) {
      rem = (rem - t) >>> 0;
      res = ((res >>> 1) + bit) >>> 0;
    } else {
      res >>>= 1;
    }
    bit >>>= 2;
  }
  return res;
}

/** Fixed-point square root (floor). Negative input returns 0. */
export function sqrt(a: Fixed): Fixed {
  if (a <= 0) return 0;
  return isqrt(a * ONE) | 0;
}

/** sqrt(dx² + dy²) without intermediate overflow (inputs are fixed). */
export function length(dx: Fixed, dy: Fixed): Fixed {
  // dx² + dy² in Q32.32 is < 2^63; scale down when large to stay below 2^53.
  const ax = dx < 0 ? -dx : dx;
  const ay = dy < 0 ? -dy : dy;
  const sq = ax * ax + ay * ay; // may exceed 2^53 for huge inputs
  if (sq < 2 ** 53) return isqrt(sq) | 0;
  const sx = Math.floor(ax / 256);
  const sy = Math.floor(ay / 256);
  return (isqrt(sx * sx + sy * sy) * 256) | 0;
}

/** Squared distance in Q16.16 (wraps on overflow). Prefer for comparisons. */
export function lengthSq(dx: Fixed, dy: Fixed): Fixed {
  return (mul(dx, dx) + mul(dy, dy)) | 0;
}
