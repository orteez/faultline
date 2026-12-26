/**
 * The "Shadows" setting and what Auto does with it (ADR-0015, shadows only). Pure. The ladder that the setting
 * overrides is in `quality.ts`.
 *
 * Auto starts from the GPU it finds and steps down when frames are slow. Something else may set the pace: a 50 Hz screen,
 * a battery saver's 30 fps, a busy CPU. Then turning shadows off gains nothing, so they come back, and only a clearly
 * slower pace makes Auto step down again. Each return raises that bar, so it cannot flap.
 */
export const SHADOW_SETTINGS = ["auto", "off", "low", "high"] as const;
export type ShadowSetting = (typeof SHADOW_SETTINGS)[number];
export type ShadowLevel = Exclude<ShadowSetting, "auto">;

export const SHADOW_MAP_SIZE: Readonly<Record<ShadowLevel, number>> = { off: 0, low: 1024, high: 2048 };

export function isSoftwareGpu(gpu: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software/i.test(gpu);
}

/** Where Auto starts, from the GPU's self-description (empty when the browser does not say). */
export function startingShadowLevel(gpu: string): ShadowLevel {
  if (isSoftwareGpu(gpu)) return "off";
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
/** Paces this close are the same. */
const SAME_PACE = 0.05;
/** After shadows came back: how much slower than that pace is slow. */
const SLOWER_PACE = 1.1;

export class AutoShadows {
  level: ShadowLevel;
  private quietUntil: number | null = null;
  private nextCheck = 0;
  private overSince: number | null = null;
  private budgetMs = OVER_BUDGET_MS;
  /** Where the steps down began, and the pace there, until it is known whether they helped. */
  private before: { level: ShadowLevel; paceMs: number } | null = null;

  constructor(start: ShadowLevel) {
    this.level = start;
  }

  /** Forgets what it has seen: frames drawn under another setting say nothing about this one. */
  restart(): void {
    this.quietUntil = null;
    this.overSince = null;
    this.before = null;
  }

  /** `intervals` returns the latest frame-to-frame times. Returns true when the level changed. */
  update(nowMs: number, intervals: () => readonly number[]): boolean {
    this.quietUntil ??= nowMs + SETTLE_MS;
    if ((this.level === "off" && !this.before) || nowMs < this.quietUntil || nowMs < this.nextCheck) return false;
    this.nextCheck = nowMs + CHECK_EVERY_MS;
    const recent = [...intervals()].sort((a, b) => a - b);
    if (recent.length < MIN_FRAMES) {
      this.overSince = null;
      return false;
    }
    const p90 = recent[Math.ceil(recent.length * 0.9) - 1] as number;
    const before = this.before;
    const helped = !before || Math.abs(p90 - before.paceMs) > before.paceMs * SAME_PACE;
    if (this.level === "off") {
      this.before = null;
      if (!before || helped) return false;
      this.budgetMs = before.paceMs * SLOWER_PACE;
      this.moveTo(before.level, nowMs);
      return true;
    }
    if (p90 <= this.budgetMs) {
      this.overSince = null;
      return false;
    }
    this.overSince ??= nowMs;
    if (nowMs - this.overSince < OVER_BUDGET_FOR_MS) return false;
    // With vsync, the first step down may gain nothing and the second a lot: judge both together.
    if (helped) this.before = { level: this.level, paceMs: p90 };
    this.moveTo(this.level === "high" ? "low" : "off", nowMs);
    return true;
  }

  private moveTo(level: ShadowLevel, nowMs: number): void {
    this.level = level;
    this.overSince = null;
    this.quietUntil = nowMs + SETTLE_MS;
  }
}
