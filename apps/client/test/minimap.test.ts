import { describe, expect, it } from "vitest";
import { minimapToWorld, worldToMinimap } from "../src/ui/minimap.ts";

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
