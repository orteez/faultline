import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ATLAS_SIZE,
  atlasSlots,
  BIOME_IDS,
  BIOMES,
  type CvdKind,
  ciede2000,
  contrastRatio,
  FACTIONS,
  hexToLab,
  isHex,
  LEADERS,
  minPairwiseDeltaE,
  RAMP_ROW,
  RELATION_COLORS,
  rampValue,
  rasterizeAtlas,
  simulateCvdHex,
  slotUv,
  TEAM_COLORS,
  TEAM_MIN_DELTA_E,
  TEAM_PALETTE_IDS,
  TOON_RAMPS,
  toCssVariables,
  toJson,
  UI,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));

describe("color math", () => {
  it("CIEDE2000 matches Sharma et al. 2005 reference pairs", () => {
    // [L1,a1,b1, L2,a2,b2, dE00] from the published test data set.
    const pairs: [number, number, number, number, number, number, number][] = [
      [50, 2.6772, -79.7751, 50, 0, -82.7485, 2.0425],
      [50, 3.1571, -77.2803, 50, 0, -82.7485, 2.8615],
      [50, 2.5, 0, 50, 3.2592, 0.335, 1.0],
      [50, 2.5, 0, 56, -27, -3, 31.903],
      [60.2574, -34.0099, 36.2677, 60.4626, -34.1751, 39.4387, 1.2644],
      [63.0109, -31.0961, -5.8663, 62.8187, -29.7946, -4.0864, 1.263],
      [22.7233, 20.0904, -46.694, 23.0331, 14.973, -42.5619, 2.0373],
      [90.9257, -0.5406, -0.9208, 88.6381, -0.8985, -0.7239, 1.5381],
    ];
    for (const [L1, a1, b1, L2, a2, b2, want] of pairs) {
      expect(ciede2000([L1, a1, b1], [L2, a2, b2])).toBeCloseTo(want, 3);
    }
  });

  it("sRGB white/black convert to L*=100/0", () => {
    expect(hexToLab("#ffffff")[0]).toBeCloseTo(100, 2);
    expect(hexToLab("#000000")[0]).toBeCloseTo(0, 2);
  });

  it("CVD simulation keeps grays gray and collapses red/green for deuteranopes", () => {
    expect(simulateCvdHex("#808080", "deuteranopia")).toBe("#808080");
    const normal = minPairwiseDeltaE(["#ff0000", "#00a000"], "normal").min;
    const deut = minPairwiseDeltaE(["#ff0000", "#00a000"], "deuteranopia").min;
    expect(deut).toBeLessThan(normal / 2);
  });
});

describe("team colors", () => {
  it("every set has 6 valid colors (3v3)", () => {
    for (const id of TEAM_PALETTE_IDS) {
      expect(TEAM_COLORS[id]).toHaveLength(6);
      for (const c of TEAM_COLORS[id]) expect(isHex(c)).toBe(true);
    }
  });

  it("default set is distinct for normal vision", () => {
    const r = minPairwiseDeltaE(TEAM_COLORS.default, "normal");
    expect(r.min, `pair ${r.pair}`).toBeGreaterThanOrEqual(TEAM_MIN_DELTA_E);
  });

  const cvd: CvdKind[] = ["deuteranopia", "protanopia", "tritanopia"];
  for (const kind of cvd) {
    it(`${kind} set is distinct under simulated ${kind} and normal vision (CIEDE2000 >= ${TEAM_MIN_DELTA_E})`, () => {
      const sim = minPairwiseDeltaE(TEAM_COLORS[kind], kind);
      expect(sim.min, `pair ${sim.pair}`).toBeGreaterThanOrEqual(TEAM_MIN_DELTA_E);
      const normal = minPairwiseDeltaE(TEAM_COLORS[kind], "normal");
      expect(normal.min, `pair ${normal.pair}`).toBeGreaterThanOrEqual(TEAM_MIN_DELTA_E);
    });
  }

  it("relation palette (self/ally/enemy/neutral) is distinct under every vision type", () => {
    const colors = Object.values(RELATION_COLORS);
    for (const v of ["normal", ...cvd] as const) {
      expect(minPairwiseDeltaE(colors, v).min).toBeGreaterThanOrEqual(TEAM_MIN_DELTA_E);
    }
  });
});

describe("palettes", () => {
  it("all palette values are valid hex", () => {
    const walk = (o: unknown): void => {
      if (typeof o === "string" && o.startsWith("#")) expect(isHex(o), o).toBe(true);
      else if (o && typeof o === "object") for (const v of Object.values(o)) walk(v);
    };
    walk({ FACTIONS, LEADERS, BIOMES, UI, TEAM_COLORS, RELATION_COLORS });
  });

  it("leader signature colors are mutually distinguishable", () => {
    const sig = Object.values(LEADERS).map((l) => l.signature);
    // Kade gold vs Terra amber are intentionally close in hue; they must still differ.
    expect(minPairwiseDeltaE(sig, "normal").min).toBeGreaterThan(5);
  });

  it("each biome has 8 strata (one per height level) with visible steps between neighbours", () => {
    for (const id of BIOME_IDS) {
      const s = BIOMES[id].strata;
      expect(s).toHaveLength(8);
      for (let i = 1; i < s.length; i++) {
        expect(ciede2000(hexToLab(s[i - 1] as string), hexToLab(s[i] as string))).toBeGreaterThan(4);
      }
    }
  });

  it("freshly dug earth is darker than grass in every biome", () => {
    for (const id of BIOME_IDS) {
      expect(hexToLab(BIOMES[id].dugEarth)[0]).toBeLessThan(hexToLab(BIOMES[id].terrain.grass)[0]);
    }
  });

  it("UI text has WCAG AA contrast on panels", () => {
    expect(contrastRatio(UI.text, UI.panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(UI.textDim, UI.panel)).toBeGreaterThanOrEqual(4.5);
  });

  it("toon ramps are monotonic with 4 stops", () => {
    for (const r of Object.values(TOON_RAMPS)) {
      for (let i = 1; i < 4; i++) {
        expect(r.stops[i]?.at).toBeGreaterThan(r.stops[i - 1]?.at as number);
        expect(r.stops[i]?.value).toBeGreaterThan(r.stops[i - 1]?.value as number);
      }
    }
    expect(rampValue("vanguard", 0)).toBeLessThan(rampValue("vanguard", 1));
  });
});

describe("atlas", () => {
  it("faction atlases share slot rows and have team-masked strips", () => {
    const a = atlasSlots("vanguard").map((s) => `${s.row}:${s.name}`);
    const b = atlasSlots("verdant").map((s) => `${s.row}:${s.name}`);
    expect(a).toEqual(b);
    expect(atlasSlots("vanguard").filter((s) => s.team)).toHaveLength(2);
    expect(atlasSlots("neutral").some((s) => s.team)).toBe(false);
    expect(FACTIONS.vanguard.primary).not.toBe(FACTIONS.verdant.primary);
  });

  it("rasterizes deterministically with alpha = team mask", () => {
    const px = rasterizeAtlas("vanguard");
    expect(px.length).toBe(ATLAS_SIZE * ATLAS_SIZE * 4);
    const team = atlasSlots("vanguard").find((s) => s.name === "team");
    const [u, v] = slotUv(team?.row as number, 0.5);
    const x = Math.floor(u * ATLAS_SIZE);
    const y = Math.floor(v * ATLAS_SIZE);
    expect(px[(y * ATLAS_SIZE + x) * 4 + 3]).toBe(255);
    const [u2, v2] = slotUv(0, 0.5);
    expect(px[(Math.floor(v2 * ATLAS_SIZE) * ATLAS_SIZE + Math.floor(u2 * ATLAS_SIZE)) * 4 + 3]).toBe(0);
    expect(rasterizeAtlas("vanguard")).toEqual(px);
    expect(RAMP_ROW).toBeLessThan(16);
  });
});

describe("generated files", () => {
  it("generated/tokens.css and tokens.json are up to date (run `pnpm --filter @faultline/art-tokens gen`)", () => {
    expect(readFileSync(join(here, "../generated/tokens.css"), "utf8")).toBe(toCssVariables());
    // JSON compared structurally: Biome may reformat the file.
    expect(JSON.parse(readFileSync(join(here, "../generated/tokens.json"), "utf8"))).toEqual(JSON.parse(toJson()));
  });

  it("CSS exposes colorblind team palettes as attribute selectors", () => {
    const css = toCssVariables();
    for (const id of TEAM_PALETTE_IDS) expect(css).toContain(`[data-team-palette="${id}"]`);
    expect(css).toContain("--fl-leader-terra: #ffb020;");
  });
});
