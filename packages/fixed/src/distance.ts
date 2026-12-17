/**
 * Point-to-point distance helpers in Q16.16.
 *
 * Unlike `length`/`lengthSq` (which take an already-subtracted delta and wrap on
 * overflow), these take two points, form the delta without int32 wrap and
 * saturate to FIXED_MAX instead of wrapping. Every intermediate is an integer
 * below 2^53, so the float64 arithmetic is exact on every engine.
 */
import { FIXED_MAX, type Fixed, isqrt } from "./fixed.ts";

/** |dx|, |dy| below this keep dx² + dy² below 2^53 (exact in float64). */
const EXACT_LIMIT = 2 ** 26;
/** Beyond EXACT_LIMIT (|d| < 2^32), drop 6 bits so the sum stays below 2^53. */
const COARSE_SHIFT = 64;
/** |d| ≥ 2^24 (256 m) ⇒ d² in Q16.16 is ≥ 2^32 > FIXED_MAX. */
const SQ_LIMIT = 2 ** 24;

/**
 * Euclidean distance between (ax, ay) and (bx, by), Q16.16, saturating at FIXED_MAX.
 * Exact floor(sqrt(dx² + dy²)) when both |dx| and |dy| are below 1024 m (2^26);
 * beyond that it under-estimates by less than 2^-8 m.
 */
export function distance(ax: Fixed, ay: Fixed, bx: Fixed, by: Fixed): Fixed {
  const dx = bx - ax; // exact: |dx| < 2^32
  const dy = by - ay;
  const ux = dx < 0 ? -dx : dx;
  const uy = dy < 0 ? -dy : dy;
  let d: number;
  if (ux < EXACT_LIMIT && uy < EXACT_LIMIT) {
    d = isqrt(ux * ux + uy * uy);
  } else {
    const sx = Math.floor(ux / COARSE_SHIFT);
    const sy = Math.floor(uy / COARSE_SHIFT);
    d = isqrt(sx * sx + sy * sy) * COARSE_SHIFT;
  }
  return Math.min(d, FIXED_MAX);
}

/**
 * Squared distance between two points in Q16.16 (m²), floor-rounded and saturating
 * at FIXED_MAX (≈ 32768 m², i.e. a distance of ≈ 181 m). Use it for range checks
 * where both sides are known to be small; it never wraps to a negative number.
 */
export function distanceSq(ax: Fixed, ay: Fixed, bx: Fixed, by: Fixed): Fixed {
  const dx = bx - ax;
  const dy = by - ay;
  const ux = dx < 0 ? -dx : dx;
  const uy = dy < 0 ? -dy : dy;
  if (ux >= SQ_LIMIT || uy >= SQ_LIMIT) return FIXED_MAX;
  const q = Math.floor((ux * ux + uy * uy) / 65536); // sum < 2^49: exact
  return Math.min(q, FIXED_MAX);
}
