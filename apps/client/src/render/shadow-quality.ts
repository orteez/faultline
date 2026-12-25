/**
 * The "Shadows" setting and what Auto does with it (ADR-0015, shadows only). Pure.
 *
 * Auto starts from the GPU it finds and only ever steps down during a session, so it cannot flap.
 */
export const SHADOW_SETTINGS = ["auto", "off", "low", "high"] as const;
export type ShadowSetting = (typeof SHADOW_SETTINGS)[number];
export type ShadowLevel = Exclude<ShadowSetting, "auto">;

export const SHADOW_MAP_SIZE: Readonly<Record<ShadowLevel, number>> = { off: 0, low: 1024, high: 2048 };

/** Where Auto starts, from the GPU's self-description (empty when the browser does not say). */
export function startingShadowLevel(gpu: string): ShadowLevel {
  if (/swiftshader|llvmpipe|softpipe|software/i.test(gpu)) return "off";
  if (/nvidia|geforce|radeon (rx|pro)|\barc\b.*\ba\d{3}|apple m\d+ (pro|max|ultra)/i.test(gpu)) return "high";
  return "low";
}

/** ADR-0015: step down when p90 stays above 18 ms for 3 s. */
export const OVER_BUDGET_MS = 18;
export const OVER_BUDGET_FOR_MS = 3000;
/** Ignored after start and after each step: shaders compile, and new maps are allocated. */
export const SETTLE_MS = 5000;
const CHECK_EVERY_MS = 500;
const MIN_FRAMES = 30;

export class AutoShadows {
  level: ShadowLevel;
  private quietUntil: number | null = null;
  private nextCheck = 0;
  private overSince: number | null = null;

  constructor(start: ShadowLevel) {
    this.level = start;
  }

  /** Forgets what it has seen: frames drawn under another setting say nothing about this one. */
  restart(): void {
    this.quietUntil = null;
    this.overSince = null;
  }

  /** `intervals` returns the latest frame-to-frame times. Returns true when the level changed. */
  update(nowMs: number, intervals: () => readonly number[]): boolean {
    this.quietUntil ??= nowMs + SETTLE_MS;
    if (this.level === "off" || nowMs < this.quietUntil || nowMs < this.nextCheck) return false;
    this.nextCheck = nowMs + CHECK_EVERY_MS;
    const recent = [...intervals()].sort((a, b) => a - b);
    const p90 = recent[Math.ceil(recent.length * 0.9) - 1] ?? 0;
    if (recent.length < MIN_FRAMES || p90 <= OVER_BUDGET_MS) {
      this.overSince = null;
      return false;
    }
    this.overSince ??= nowMs;
    if (nowMs - this.overSince < OVER_BUDGET_FOR_MS) return false;
    this.level = this.level === "high" ? "low" : "off";
    this.overSince = null;
    this.quietUntil = nowMs + SETTLE_MS;
    return true;
  }
}
