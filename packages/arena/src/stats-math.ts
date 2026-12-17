/** Small, dependency-free statistics used by aggregate / compare / sweep (floats are fine here: not sim code). */

export interface Proportion {
  /** Successes. */
  k: number;
  n: number;
  /** k / n (0 when n = 0). */
  p: number;
  /** Wilson score interval (default 95 %). */
  lo: number;
  hi: number;
}

/** Wilson score interval for k successes in n trials. z = 1.96 → 95 %. */
export function wilson(k: number, n: number, z = 1.96): Proportion {
  if (n <= 0) return { k, n, p: 0, lo: 0, hi: 1 };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { k, n, p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Linear-interpolated quantile, q in [0, 1]. */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const median = (xs: readonly number[]): number => quantile(xs, 0.5);

export function variance(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export interface TestResult {
  /** b − a. */
  diff: number;
  z: number;
  /** Two-sided p-value. */
  p: number;
  significant: boolean;
}

/** Two-proportion z-test (pooled), two-sided. */
export function twoProportionTest(k1: number, n1: number, k2: number, n2: number, alpha = 0.05): TestResult {
  if (n1 === 0 || n2 === 0) return { diff: 0, z: 0, p: 1, significant: false };
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const pool = (k1 + k2) / (n1 + n2);
  const se = Math.sqrt(pool * (1 - pool) * (1 / n1 + 1 / n2));
  const z = se === 0 ? 0 : (p2 - p1) / se;
  const p = 2 * (1 - normalCdf(Math.abs(z)));
  return { diff: p2 - p1, z, p, significant: p < alpha };
}

/** Welch's test on means with a normal approximation (fine for the n ≥ 20 batches we run). */
export function welchTest(a: readonly number[], b: readonly number[], alpha = 0.05): TestResult {
  if (a.length < 2 || b.length < 2) return { diff: mean(b) - mean(a), z: 0, p: 1, significant: false };
  const se = Math.sqrt(variance(a) / a.length + variance(b) / b.length);
  const diff = mean(b) - mean(a);
  const z = se === 0 ? 0 : diff / se;
  const p = 2 * (1 - normalCdf(Math.abs(z)));
  return { diff, z, p, significant: p < alpha };
}
