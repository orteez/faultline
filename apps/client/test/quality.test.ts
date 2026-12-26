import { describe, expect, it } from "vitest";
import {
  applyQuality,
  type Drawn,
  type Gpu,
  LADDER,
  ladderFor,
  Quality,
  type QualityTarget,
  qualityFromUrl,
  rungPicture,
  type ScreenView,
  TIER_RUNG,
  tierOfRung,
  watchPixelRatio,
} from "../src/render/quality.ts";
import { OVER_BUDGET_FOR_MS, SETTLE_MS } from "../src/render/shadow-quality.ts";

const gpu = (name: string, fallback = false): Gpu => ({ name, fallback });
const STRONG = gpu("ANGLE (NVIDIA, NVIDIA GeForce RTX 3060)");
const OTHER = gpu("ANGLE (AMD, AMD Radeon 680M (radeonsi rembrandt))");
const SOFTWARE = gpu("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))");
const picture = (d: Drawn) => [d.ratio, d.ground, d.shadows];
const slow = () => new Array<number>(120).fill(40);

/** Plays slow frames for a minute. */
function play(quality: Quality, screenRatio = 2): Drawn {
  let drawn = quality.drawn(screenRatio);
  for (let t = 0; t < 60_000; t += 100) drawn = quality.update(t, screenRatio, slow);
  return drawn;
}

describe("the ladder", () => {
  it("is the table of ADR-0040 §1, without the 0.75 rung", () => {
    expect(LADDER.map((r) => [r.maxRatio, r.ground, r.shadows])).toEqual([
      [2, "full", "high"],
      [2, "lite", "low"],
      [1.5, "lite", "low"],
      [1, "lite", "low"],
      [1, "lite", "off"],
    ]);
    expect(TIER_RUNG).toEqual({ high: 0, med: 2, low: 4 });
    expect(LADDER.map((_, i) => tierOfRung(i))).toEqual(["high", "med", "med", "low", "low"]);
  });

  it("skips the rungs that draw the same as the one above", () => {
    expect(ladderFor(1, "auto")).toEqual([0, 1, 4]);
    expect(ladderFor(1.25, "auto")).toEqual([0, 1, 3, 4]);
    expect(ladderFor(2, "auto")).toEqual([0, 1, 2, 3, 4]);
    // A fixed Shadows value leaves only the pixel ratio.
    for (const shadows of ["off", "low", "high"] as const) {
      expect(ladderFor(1, shadows)).toEqual([0]);
      expect(ladderFor(1.25, shadows)).toEqual([0, 3]);
      expect(ladderFor(2, shadows)).toEqual([0, 2, 3]);
    }
  });

  it("lets the Shadows setting replace the ground and shadow columns, not the ratio", () => {
    expect(rungPicture(TIER_RUNG.low, "high")).toEqual({ maxRatio: 1, ground: "full", shadows: "high" });
    expect(rungPicture(TIER_RUNG.high, "off")).toEqual({ maxRatio: 2, ground: "lite", shadows: "off" });
    expect(rungPicture(TIER_RUNG.med, "low")).toEqual({ maxRatio: 1.5, ground: "lite", shadows: "low" });
    expect(rungPicture(TIER_RUNG.med, "auto")).toBe(LADDER[2]);
  });
});

describe("a fixed tier", () => {
  it.each([
    ["high", [2, "full", "high"]],
    ["med", [1.5, "lite", "low"]],
    ["low", [1, "lite", "off"]],
  ] as const)("draws %s as the table says, on any GPU", (setting, expected) => {
    for (const g of [STRONG, OTHER, SOFTWARE]) {
      const drawn = new Quality(g, setting, "auto").drawn(2);
      expect(picture(drawn)).toEqual(expected);
      expect(drawn.tier).toBe(setting);
    }
  });

  it("never draws more device pixels than the screen has", () => {
    expect(new Quality(OTHER, "high", "auto").drawn(1).ratio).toBe(1);
    expect(new Quality(OTHER, "med", "auto").drawn(1.25).ratio).toBe(1.25);
    expect(new Quality(OTHER, "high", "auto").drawn(3).ratio).toBe(2);
  });

  it("is never changed by the game, however slow it gets", () => {
    for (const setting of ["high", "med", "low"] as const) {
      const quality = new Quality(STRONG, setting, "auto");
      // Long enough for Auto to step once; played for longer it would come back to where it began.
      for (let t = 0; t < SETTLE_MS + OVER_BUDGET_FOR_MS + 1000; t += 100) quality.update(t, 2, slow);
      expect(quality.drawn(2)).toEqual(new Quality(STRONG, setting, "auto").drawn(2));
      // Nor has Auto moved behind its back.
      quality.set("auto", "auto");
      expect(quality.drawn(2).shadows).toBe("high");
    }
  });
});

describe("Auto, as long as it means AutoShadows", () => {
  it("starts where today's game starts, at today's pixel ratio", () => {
    expect(picture(new Quality(STRONG, "auto", "auto").drawn(2))).toEqual([2, "full", "high"]);
    expect(picture(new Quality(OTHER, "auto", "auto").drawn(2))).toEqual([2, "lite", "low"]);
    expect(picture(new Quality(gpu(""), "auto", "auto").drawn(3))).toEqual([2, "lite", "low"]);
  });

  it("starts a software renderer at the lowest rung", () => {
    for (const g of [SOFTWARE, gpu("llvmpipe (LLVM 15.0.7, 256 bits)"), gpu("some adapter", true)]) {
      const drawn = new Quality(g, "auto", "auto").drawn(2);
      expect(picture(drawn)).toEqual([1, "lite", "off"]);
      expect([drawn.rung, drawn.tier]).toEqual([4, "low"]);
    }
  });

  it("steps the shadows and the ground that goes with them, and names the rung", () => {
    const quality = new Quality(STRONG, "auto", "auto");
    const seen: string[] = [];
    const vsync = () => new Array<number>(120).fill(quality.drawn(2).shadows === "off" ? 16.7 : 33.3);
    for (let t = 0; t < 2 * (SETTLE_MS + OVER_BUDGET_FOR_MS) + 5000; t += 100) {
      const d = quality.update(t, 2, vsync);
      const line = `${d.rung} ${d.tier} ${picture(d).join(" ")}`;
      if (seen.at(-1) !== line) seen.push(line);
    }
    expect(seen).toEqual(["0 high 2 full high", "1 med 2 lite low", "4 low 2 lite off"]);
  });

  it("leaves a fixed Shadows value alone", () => {
    for (const [shadows, expected] of [
      ["off", [2, "lite", "off"]],
      ["low", [2, "lite", "low"]],
      ["high", [2, "full", "high"]],
    ] as const) {
      expect(picture(play(new Quality(OTHER, "auto", shadows)))).toEqual(expected);
    }
  });

  it("forgets what it saw when a setting changes", () => {
    const quality = new Quality(STRONG, "auto", "auto");
    for (let t = 0; t < SETTLE_MS + OVER_BUDGET_FOR_MS - 500; t += 100) quality.update(t, 2, slow);
    quality.set("low", "auto");
    quality.set("auto", "auto");
    // Without the restart this is the frame that steps.
    for (let t = SETTLE_MS + OVER_BUDGET_FOR_MS - 500; t < SETTLE_MS + OVER_BUDGET_FOR_MS + 2000; t += 100) {
      expect(quality.update(t, 2, slow).shadows).toBe("high");
    }
  });
});

describe("applying a rung", () => {
  it("sets the pixel ratio only when it changes, and the shadows and ground", () => {
    const calls: string[] = [];
    let ratio = 2;
    const target: QualityTarget = {
      get pixelRatio() {
        return ratio;
      },
      setPixelRatio: (r) => {
        ratio = r;
        calls.push(`ratio ${r}`);
      },
      setShadows: (level) => calls.push(`shadows ${level}`),
      setGround: (ground) => calls.push(`ground ${ground}`),
    };
    applyQuality(new Quality(OTHER, "high", "auto").drawn(2), target);
    applyQuality(new Quality(OTHER, "low", "auto").drawn(2), target);
    expect(calls).toEqual(["shadows high", "ground full", "ratio 1", "shadows off", "ground lite"]);
  });
});

describe("?quality=", () => {
  const read = (query: string) => qualityFromUrl(new URLSearchParams(query));

  it("takes the four values and nothing else", () => {
    expect(["low", "med", "high", "auto"].map((q) => read(`quality=${q}`))).toEqual(["low", "med", "high", "auto"]);
    expect([read(""), read("quality=ultra"), read("quality=")]).toEqual([null, null, null]);
  });

  it("means med in a benchmark that does not say", () => {
    expect(read("bench=units300")).toBe("med");
    expect(read("bench=units300&quality=high")).toBe("high");
  });
});

describe("the screen's pixel ratio", () => {
  it("is watched again after each change", () => {
    const queries: string[] = [];
    let listener = () => {};
    const view: ScreenView & { devicePixelRatio: number } = {
      devicePixelRatio: 2,
      matchMedia: (query) => {
        queries.push(query);
        return {
          addEventListener: (_type, l) => {
            listener = l;
          },
        };
      },
    };
    const seen: number[] = [];
    watchPixelRatio(view, (r) => seen.push(r));
    view.devicePixelRatio = 1;
    listener();
    view.devicePixelRatio = 1.5;
    listener();
    expect(seen).toEqual([1, 1.5]);
    expect(queries).toEqual(["(resolution: 2dppx)", "(resolution: 1dppx)", "(resolution: 1.5dppx)"]);
  });
});
