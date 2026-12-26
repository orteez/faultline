/**
 * The quality ladder (ADR-0040 §1, §5). Pure.
 *
 * A tier may set the pixel ratio, the ground shader and the shadow level, and nothing else (§7): nothing here knows
 * the match, so nothing here can change what a player can see of it.
 *
 * Auto still means `AutoShadows`: it steps the shadow level, with the ground that goes with it, and leaves the pixel
 * ratio alone.
 */
import {
  AutoShadows,
  isSoftwareGpu,
  type ShadowLevel,
  type ShadowSetting,
  startingShadowLevel,
} from "./shadow-quality.ts";

export const QUALITY_SETTINGS = ["auto", "low", "med", "high"] as const;
export type QualitySetting = (typeof QUALITY_SETTINGS)[number];
export type Tier = Exclude<QualitySetting, "auto">;
export type Ground = "full" | "lite";

export interface Rung {
  /** The most device pixels drawn per CSS pixel. */
  readonly maxRatio: number;
  readonly ground: Ground;
  readonly shadows: ShadowLevel;
}

/** Best first; the index is the rung's number. The 0.75 rung does not ship (§7). */
export const LADDER: readonly Rung[] = [
  { maxRatio: 2, ground: "full", shadows: "high" },
  { maxRatio: 2, ground: "lite", shadows: "low" },
  { maxRatio: 1.5, ground: "lite", shadows: "low" },
  { maxRatio: 1, ground: "lite", shadows: "low" },
  { maxRatio: 1, ground: "lite", shadows: "off" },
];

export const TIER_RUNG: Readonly<Record<Tier, number>> = { high: 0, med: 2, low: 4 };

/** A rung between two tiers takes the name of the lower one. */
export function tierOfRung(rung: number): Tier {
  return rung <= TIER_RUNG.high ? "high" : rung <= TIER_RUNG.med ? "med" : "low";
}

/** A rung with the Shadows setting applied: anything but `auto` replaces the ground and shadow columns. */
export function rungPicture(rung: number, shadows: ShadowSetting): Rung {
  const base = LADDER[rung] as Rung;
  if (shadows === "auto") return base;
  return { maxRatio: base.maxRatio, shadows, ground: shadows === "high" ? "full" : "lite" };
}

/** The rungs that differ on a screen: one that would draw the same as the rung above it is skipped. */
export function ladderFor(screenRatio: number, shadows: ShadowSetting): number[] {
  const out: number[] = [];
  let above = "";
  for (let rung = 0; rung < LADDER.length; rung++) {
    const p = rungPicture(rung, shadows);
    const drawn = `${Math.min(screenRatio, p.maxRatio)} ${p.ground} ${p.shadows}`;
    if (drawn !== above) out.push(rung);
    above = drawn;
  }
  return out;
}

/** `?quality=` for one page load; `?bench=` without it means `med` (ADR-0015). */
export function qualityFromUrl(params: URLSearchParams): QualitySetting | null {
  const asked = params.get("quality") as QualitySetting | null;
  if (asked && QUALITY_SETTINGS.includes(asked)) return asked;
  return params.has("bench") ? "med" : null;
}

export interface Gpu {
  /** What the GPU calls itself; empty when the browser does not say. */
  readonly name: string;
  /** WebGPU's software fallback. */
  readonly fallback: boolean;
}

/** What to draw now. */
export interface Drawn extends Rung {
  readonly setting: QualitySetting;
  readonly rung: number;
  readonly tier: Tier;
  /** The pixel ratio drawn, and the screen's. */
  readonly ratio: number;
  readonly screenRatio: number;
}

/** Where Auto stands, by its shadow level. */
const AUTO_RUNG: Readonly<Record<ShadowLevel, number>> = { high: 0, low: 1, off: 4 };

export class Quality {
  private readonly auto: AutoShadows;
  private readonly software: boolean;
  private setting: QualitySetting;
  private shadows: ShadowSetting;

  constructor(gpu: Gpu, setting: QualitySetting, shadows: ShadowSetting) {
    this.software = gpu.fallback || isSoftwareGpu(gpu.name);
    this.auto = new AutoShadows(this.software ? "off" : startingShadowLevel(gpu.name));
    this.setting = setting;
    this.shadows = shadows;
  }

  set(setting: QualitySetting, shadows: ShadowSetting): void {
    if (setting === this.setting && shadows === this.shadows) return;
    this.setting = setting;
    this.shadows = shadows;
    this.auto.restart();
  }

  /** Once per drawn frame, before drawing. `intervals` feeds Auto; a fixed tier is never changed by it. */
  update(nowMs: number, screenRatio: number, intervals: () => readonly number[]): Drawn {
    if (this.setting === "auto" && this.shadows === "auto") this.auto.update(nowMs, intervals);
    return this.drawn(screenRatio);
  }

  drawn(screenRatio: number): Drawn {
    const { setting } = this;
    let rung: number;
    let picture: Rung;
    if (setting === "auto") {
      const level = this.shadows === "auto" ? this.auto.level : this.shadows;
      rung = AUTO_RUNG[level];
      // Today's picture: the pixel ratio is capped at 2 whatever the level. A software renderer starts at the lowest
      // rung (§2), and Auto does not leave its ratio.
      const maxRatio = (LADDER[this.software ? TIER_RUNG.low : 0] as Rung).maxRatio;
      picture = { maxRatio, ground: level === "high" ? "full" : "lite", shadows: level };
    } else {
      rung = TIER_RUNG[setting];
      picture = rungPicture(rung, this.shadows);
    }
    return {
      ...picture,
      setting,
      rung,
      tier: tierOfRung(rung),
      ratio: Math.min(screenRatio, picture.maxRatio),
      screenRatio,
    };
  }
}

/** The only things a tier may set (§7). */
export interface QualityTarget {
  readonly pixelRatio: number;
  setPixelRatio(ratio: number): void;
  setShadows(level: ShadowLevel): void;
  setGround(ground: Ground): void;
}

/** Applies a rung. Call at the start of a frame and draw it after: a resized canvas is empty until drawn. */
export function applyQuality(drawn: Drawn, target: QualityTarget): void {
  // Setting it allocates the frame buffers again, so only on a change.
  if (target.pixelRatio !== drawn.ratio) target.setPixelRatio(drawn.ratio);
  target.setShadows(drawn.shadows);
  target.setGround(drawn.ground);
}

export interface ScreenView {
  readonly devicePixelRatio: number;
  matchMedia(query: string): {
    addEventListener(type: "change", listener: () => void, options: { once: true }): void;
  };
}

/** Calls `onChange` when the screen's pixel ratio changes, also when the window keeps its size. */
export function watchPixelRatio(view: ScreenView, onChange: (ratio: number) => void): void {
  // A query names one ratio, so it is made again after each change.
  view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`).addEventListener(
    "change",
    () => {
      onChange(view.devicePixelRatio);
      watchPixelRatio(view, onChange);
    },
    { once: true },
  );
}
