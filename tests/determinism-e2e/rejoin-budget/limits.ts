/** The drop lengths of `drop.ts` and the limits their samples are judged by (ADR-0036, ADR-0039 §5). */

/** Drop lengths every browser is sampled at, in seconds. */
const DROPS = [3, 10, 12];
/** Longer than Firefox takes to start holding a path back, so only Firefox is sampled at them (ADR-0039). */
const EXTRA_DROPS: Record<string, number[]> = { firefox: [30] };

export const defaultDrops = (browser: string): number[] => [...DROPS, ...(EXTRA_DROPS[browser] ?? [])];

/** The worst "Block end → open" allowed, in ms by drop length in s; a browser's own entries come first. */
const OPEN_LIMITS_MS: Record<string, Record<number, number>> = {
  all: { 3: 3500, 10: 6000, 12: 6000 },
  // By then Firefox holds `/ws` back, and every second attempt takes a new path instead (ADR-0039).
  firefox: { 30: 8000 },
};

/**
 * ADR-0036: no sample may take longer from open to control, at the drops it was set for, and after 30 s in Firefox
 * (ADR-0039 §5). Any other drop is only recorded.
 */
const CONTROL_LIMIT_MS = 1000;

export const controlLimitMs = (browser: string, dropSeconds: number): number | undefined =>
  defaultDrops(browser).includes(dropSeconds) ? CONTROL_LIMIT_MS : undefined;

/** Undefined for a drop that is recorded without a limit. */
export const openLimitMs = (browser: string, dropSeconds: number): number | undefined =>
  OPEN_LIMITS_MS[browser]?.[dropSeconds] ?? OPEN_LIMITS_MS.all[dropSeconds];
