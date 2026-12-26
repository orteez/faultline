import { RELATION_COLORS, TEAM_COLORS, TEAM_PALETTE_IDS } from "@faultline/art-tokens";
import { NEUTRAL_PLAYER } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { disasterMarkerRect, MARKER_MIN_PX, minimapToWorld, ownerColor, worldToMinimap } from "../src/ui/minimap.ts";

describe("minimap coordinate helpers", () => {
  const worldW = 256;
  const worldH = 256;
  const sizePx = 188;

  it("maps origin, center, and far corner accurately", () => {
    expect(worldToMinimap(0, 0, worldW, worldH, sizePx)).toEqual([0, 0]);
    expect(worldToMinimap(worldW / 2, worldH / 2, worldW, worldH, sizePx)).toEqual([sizePx / 2, sizePx / 2]);
    expect(worldToMinimap(worldW, worldH, worldW, worldH, sizePx)).toEqual([sizePx, sizePx]);

    expect(minimapToWorld(0, 0, worldW, worldH, sizePx)).toEqual([0, 0]);
    expect(minimapToWorld(sizePx / 2, sizePx / 2, worldW, worldH, sizePx)).toEqual([worldW / 2, worldH / 2]);
    expect(minimapToWorld(sizePx, sizePx, worldW, worldH, sizePx)).toEqual([worldW, worldH]);
  });

  it("round-trips arbitrary in-bounds world coordinates on rectangular maps", () => {
    const rectW = 320;
    const rectH = 192;
    const samples: [number, number][] = [
      [12.5, 48.25],
      [160, 96],
      [319, 1.5],
      [88, 175.75],
    ];
    for (const [wx, wz] of samples) {
      const [mx, my] = worldToMinimap(wx, wz, rectW, rectH, sizePx);
      const [rx, rz] = minimapToWorld(mx, my, rectW, rectH, sizePx);
      expect(rx).toBeCloseTo(wx, 6);
      expect(rz).toBeCloseTo(wz, 6);
    }
  });

  it("clamps out-of-bounds coordinates and guards zero-sized dimensions", () => {
    expect(worldToMinimap(-50, 999, worldW, worldH, sizePx)).toEqual([0, sizePx]);
    expect(minimapToWorld(-10, sizePx + 40, worldW, worldH, sizePx)).toEqual([0, worldH]);

    expect(worldToMinimap(10, 10, 0, worldH, sizePx)).toEqual([0, 0]);
    expect(worldToMinimap(10, 10, worldW, 0, sizePx)).toEqual([0, 0]);
    expect(worldToMinimap(10, 10, worldW, worldH, 0)).toEqual([0, 0]);
    expect(minimapToWorld(10, 10, worldW, worldH, 0)).toEqual([0, 0]);
    expect(minimapToWorld(10, 10, 0, worldH, sizePx)).toEqual([0, 0]);
  });
});

describe("ownerColor", () => {
  it("gives what nobody owns the neutral colour in every palette, and players theirs", () => {
    for (const id of TEAM_PALETTE_IDS) {
      const palette = TEAM_COLORS[id];
      expect(ownerColor(palette, NEUTRAL_PLAYER)).toBe(RELATION_COLORS.neutral);
      expect(palette).not.toContain(ownerColor(palette, NEUTRAL_PLAYER));
      expect(palette.map((_, slot) => ownerColor(palette, slot))).toEqual([...palette]);
      expect(ownerColor(palette, palette.length)).toBe(palette[0]);
    }
  });
});

describe("disaster marker box", () => {
  it("wraps a zone that is big enough", () => {
    expect(disasterMarkerRect({ x0: 32, y0: 64, x1: 63, y1: 95 }, 128, 128, 188)).toEqual({
      x: 47,
      y: 94,
      w: 47,
      h: 47,
    });
  });

  it("never gets smaller than 14 px, and stays on the minimap at its edges", () => {
    for (const cell of [0, 128, 255]) {
      const rect = disasterMarkerRect({ x0: cell, y0: cell, x1: cell, y1: cell }, 256, 256, 188);
      expect([rect.w, rect.h]).toEqual([MARKER_MIN_PX, MARKER_MIN_PX]);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.w).toBeLessThanOrEqual(188);
    }
  });
});
