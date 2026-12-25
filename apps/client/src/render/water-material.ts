/**
 * Stylised water (ADR-0007). It is drawn on exactly the top faces of the sim's water cells, so it shows what
 * the game state says, floods included. Shallow water is pale and deep water dark, foam hugs every shore, and
 * glints drift across it. All movement comes from one time uniform.
 */
import { BIOMES, type BiomeId, hexToRgb, mixHex, type Rgb, toLinear } from "@faultline/art-tokens";
import { abs, color, float, fract, max, mix, positionWorld, sin, smoothstep, texture, vec2 } from "three/tsl";
import type { DataTexture, MeshToonNodeMaterial, Node } from "three/webgpu";
import { CELL_SIZE } from "../terrain-mesh.ts";
import { SHORE_REACH, SHORE_STEP } from "./terrain-cells.ts";
import { type ToonLight, toonMaterial } from "./toon-material.ts";

export interface WaterColours {
  shallow: Rgb;
  deep: Rgb;
  foam: Rgb;
}

export function waterColours(biome: BiomeId): WaterColours {
  const water = BIOMES[biome].terrain.water;
  return {
    shallow: toLinear(mixHex(water, "#ffffff", 0.18)),
    deep: toLinear(mixHex(water, "#10357a", 0.48)),
    foam: toLinear(hexToRgb("#f2fdff")),
  };
}

export interface WaterMaterialOptions {
  biome: BiomeId;
  light: ToonLight;
  noise: DataTexture;
  shore: DataTexture;
  fog: DataTexture;
  /** Seconds of water movement; held still for reduced motion. */
  time: Node<"float">;
  width: number;
  height: number;
}

export function waterMaterial(opts: WaterMaterialOptions): MeshToonNodeMaterial {
  const { noise, time } = opts;
  const colours = waterColours(opts.biome);
  const pos = positionWorld.xz;
  const uv = pos.div(vec2(opts.width * CELL_SIZE, opts.height * CELL_SIZE));
  // Cells from the shore: 0.5 on the shoreline itself.
  const shore = texture(opts.shore, uv).r.mul(255 / SHORE_STEP);

  // Two broad layers drifting across each other; their sum is the swell, its contours the glints.
  const a = texture(noise, pos.div(vec2(26, 17)).add(vec2(time.mul(0.022), time.mul(0.012))));
  const b = texture(noise, pos.div(vec2(19, 12)).sub(vec2(time.mul(0.017), time.mul(-0.026))));
  const swell = a.r.add(b.r).mul(0.5);

  const depth = smoothstep(0.7, SHORE_REACH * 0.8, shore.add(a.r.sub(0.5).mul(1.4)));
  let surface: Node<"vec3"> = mix(color(...colours.shallow), color(...colours.deep), depth);
  surface = surface.mul(swell.sub(0.5).mul(0.22).add(1));

  // Glints: short bright strokes along the swell's contours, sparse enough to leave the colour readable.
  const crest = float(1).sub(smoothstep(0.008, 0.03, abs(fract(swell.mul(5)).sub(0.5)).mul(0.2)));
  surface = mix(surface, color(...colours.foam), crest.mul(smoothstep(0.62, 0.74, a.g)).mul(0.5));

  // Foam: a solid rim at the shore and a broken line that laps in toward it.
  const edge = shore.add(b.r.sub(0.5).mul(0.3));
  const rim = float(1).sub(smoothstep(0.62, 0.7, edge));
  const lap = sin(edge.mul(11).add(time.mul(1.8)));
  const ring = smoothstep(0.6, 0.9, lap)
    .mul(float(1).sub(smoothstep(0.8, 1.2, edge)))
    .mul(smoothstep(0.35, 0.6, a.g));
  surface = mix(surface, color(...colours.foam), max(rim, ring.mul(0.6)));

  const material = toonMaterial(opts.light, "terrain");
  material.colorNode = surface.mul(texture(opts.fog, uv).r);
  return material;
}
