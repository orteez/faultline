/** BrushImpl backed by the @faultline/map brushes (the editor's only terrain-mutation path). */
import {
  brushFlag,
  brushFlatten,
  brushLower,
  brushPaintTerrain,
  brushRaise,
  brushRamp,
  brushSmooth,
} from "@faultline/map";
import type { BrushImpl } from "./dispatch.ts";

export const mapBrushes: BrushImpl = {
  raise: (m, c, r, amount) => brushRaise(m, c, r, { amount }),
  lower: (m, c, r, amount) => brushLower(m, c, r, { amount }),
  flatten: (m, c, r, height) => brushFlatten(m, c, r, { height }),
  smooth: (m, c, r, strength) => brushSmooth(m, c, r, { iterations: strength }),
  ramp: (m, from, to, r) => brushRamp(m, from, to, Math.max(1, r)),
  paint: (m, c, r, terrain) => brushPaintTerrain(m, c, r, { terrain }),
  flag: (m, c, r, flag, on) => brushFlag(m, c, r, { flag, set: on }),
};
