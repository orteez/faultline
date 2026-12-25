/**
 * The ground and cliff shader (ADR-0007), in TSL so it runs on WebGPU and WebGL2.
 *
 * - Tops: the cell's colour, grain and blotches by surface type, gentle broad variation, a light lip above
 *   every cliff edge and shade at the foot of every wall, and treads on ramps.
 * - Walls: rock layers fixed to world height, so they line up across cells and stay put when ground is raised
 *   or lowered; broken into blocks, capped with the top's own grass or snow, dark at the base.
 */
import { BIOMES, type BiomeId, hexToRgb, toLinear } from "@faultline/art-tokens";
import {
  abs,
  add,
  clamp,
  color,
  float,
  floor,
  fract,
  fwidth,
  int,
  max,
  min,
  mix,
  mod,
  normalWorld,
  positionWorld,
  sin,
  smoothstep,
  step,
  sub,
  texture,
  uniformArray,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import { Color, type DataTexture, type MeshToonNodeMaterial, type Node } from "three/webgpu";
import { CELL_SIZE, LEVEL_HEIGHT, MAX_LEVEL } from "../terrain-mesh.ts";
import { DECAL_ONE, TILE, TILE_COLUMNS, TILE_ROWS } from "./terrain-decals.ts";
import { type ToonLight, toonMaterial } from "./toon-material.ts";

/** Peak mix toward fresh earth for a just-edited cell; walls keep more of their layers. */
const FRESH_TINT_STRENGTH = 0.7;
const FRESH_WALL_STRENGTH = 0.3;

export interface TerrainTextures {
  info: DataTexture;
  color: DataTexture;
  noise: DataTexture;
  fresh: DataTexture;
  fog: DataTexture;
  decals: DataTexture;
  strata: DataTexture;
}

export interface TerrainMaterialOptions {
  biome: BiomeId;
  light: ToonLight;
  textures: TerrainTextures;
  width: number;
  height: number;
  /**
   * The full shader adds wandering edges, per-surface patterns and broken rock. Both show the same cliffs,
   * ramps, layers and lips: the lite one only drops decoration.
   */
  detail: boolean;
}

type F = Node<"float">;

/** Bit `b` (a power of two) of a byte held in a float: 0 or 1. */
const bit = (v: F, b: number): F => mod(floor(v.div(b)), 2);

/** 1 within `width` metres of an edge `dist` metres away, fading over the screen pixel. */
const band = (dist: F, width: F | number, px: F): F => float(1).sub(smoothstep(sub(width, px), add(width, px), dist));

export function terrainMaterial(opts: TerrainMaterialOptions): MeshToonNodeMaterial {
  const { textures: t, width, height, detail } = opts;
  const biome = BIOMES[opts.biome];
  const snowy = opts.biome === "snow" ? 1 : 0;
  const size = vec2(width, height);
  const uvOfCell = (cell: Node<"vec2">) => cell.add(0.5).div(size);

  const pos = positionWorld;
  const up = normalWorld.y;
  const wall = step(abs(up), 0.5);
  const px = max(fwidth(pos.x), fwidth(pos.z)).add(fwidth(pos.y)).add(0.001);

  // The cell that owns the fragment: walls lie on cell borders, so nudge them back into the higher cell.
  const at = pos.xz.sub(normalWorld.xz.mul(0.05)).div(CELL_SIZE);
  const own = floor(at);
  const ownInfo = texture(t.info, uvOfCell(own)).mul(255);
  const ownBits = floor(ownInfo.r.add(0.5));

  const dugEarth = toLinear(hexToRgb(biome.dugEarth));
  const strata = uniformArray(
    biome.strata.map((hex) => new Color().fromArray(toLinear(hexToRgb(hex)) as unknown as number[])),
    "color",
  );
  const y = pos.y;
  const u = mix(pos.x, pos.z, step(0.5, abs(normalWorld.x)));
  const stratumAt = (layer: F) => strata.element(int(clamp(layer, 0, MAX_LEVEL))) as unknown as Node<"vec3">;

  // Cliff edges: a lit lip above each drop, shade at the foot of each rise. Read from the cell's own mask.
  const edges = (ground: Node<"vec3">, wobble: F): Node<"vec3"> => {
    const mask = floor(ownInfo.b.add(0.5));
    const local = pos.xz.sub(own.mul(CELL_SIZE));
    const sideDist = vec4(local.x, float(CELL_SIZE).sub(local.x), local.y, float(CELL_SIZE).sub(local.y));
    // Distance to the nearest drop and the nearest rise; a side without one is pushed out of reach.
    const nearest = (sides: Node<"vec4">): F => {
      const d = sideDist.add(
        float(1)
          .sub(mod(floor(sides), 2))
          .mul(10),
      );
      return min(min(d.x, d.y), min(d.z, d.w));
    };
    const toDrop = nearest(vec4(mask).div(vec4(1, 2, 4, 8)));
    const toRise = nearest(vec4(mask).div(vec4(16, 32, 64, 128)));
    const lipped = mix(ground, ground.mul(1.22).add(0.025), band(toDrop.add(wobble), 0.34, px));
    const lined = mix(lipped, lipped.mul(0.62), band(toDrop, 0.09, px));
    return lined.mul(float(1).sub(clamp(float(1).sub(toRise.add(wobble).div(0.75)), 0, 1).mul(0.3)));
  };

  // Ramps: treads across the climb.
  const treads = (): F => {
    const climb = mix(pos.x, pos.z, bit(ownBits, 64)).div(0.5);
    const fade = float(1).sub(smoothstep(0.08, 0.25, fwidth(climb)));
    return smoothstep(0.55, 0.65, fract(climb)).sub(0.35).mul(-0.2).mul(fade).mul(bit(ownBits, 8)).add(1);
  };

  const fullSurface = () => {
    // ------------------------------------------------------------ noise, in world metres
    // Three lookups serve all the ground: fetches are what this shader can least afford (ADR-0015).
    const mid = texture(t.noise, pos.xz.div(19));
    const fine = texture(t.noise, vec2(pos.z, pos.x.negate()).div(9));
    const macro = texture(t.noise, pos.xz.div(83)).r.sub(0.5);

    const open = bit(ownBits, 32).mul(float(1).sub(wall));
    const warped = at.add(vec2(mid.g, fine.g).sub(0.5).mul(0.55).mul(open));
    // One fetch for two jobs: a top reads the cell its wandering edge lands on, a wall the cell below it.
    const outer = floor(pos.xz.add(normalWorld.xz.mul(0.5)).div(CELL_SIZE));
    const info = texture(t.info, uvOfCell(mix(floor(warped), outer, wall))).mul(255);
    const bits = floor(info.r.add(0.5));
    const type = mod(bits, 8);
    const isType = (id: number) => step(abs(type.sub(id)), 0.5);

    // ------------------------------------------------------------ tops
    // Sharp bilinear: linear filtering over only a narrow band at each cell border, and only on open cells.
    const soft = clamp(fwidth(at.x).add(fwidth(at.y)).mul(0.5).add(0.22), 0.0, 1.0);
    const tc = warped.sub(0.5);
    const sharp = clamp(fract(tc).sub(0.5).div(soft).add(0.5), 0, 1);
    const blended = floor(tc).add(0.5).add(sharp).div(size);
    const topBase = texture(t.color, mix(uvOfCell(own), blended, open)).rgb;

    const grass = isType(0);
    const forest = isType(1);
    const mud = isType(3);
    const rock = max(isType(4), bit(bits, 128).mul(0.7));
    const crystal = isType(5);
    const dug = bit(bits, 16);
    const earth = max(mud, dug);

    // Grass: fine blades and darker tufts. Snow: soft drifts only.
    const tuft = smoothstep(0.62, 0.78, mid.g).mul(smoothstep(0.45, 0.7, fine.g));
    const grassShade = fine.g
      .sub(0.5)
      .mul(0.2)
      .sub(tuft.mul(0.16))
      .add(smoothstep(0.7, 0.85, fine.r).mul(0.06));
    const snowShade = mid.r.sub(0.5).mul(0.09).add(fine.g.sub(0.5).mul(0.035));
    let shade: F = grass.mul(mix(grassShade, snowShade, float(snowy)));
    // Forest: a canopy of dark clumps with lit crowns.
    shade = shade.add(
      forest.mul(
        smoothstep(0.45, 0.6, mid.g)
          .mul(0.2)
          .sub(0.23)
          .add(smoothstep(0.68, 0.8, fine.g).mul(0.12)),
      ),
    );
    // Mud and dug earth: wet blotches and pale pebbles.
    shade = shade.add(
      earth.mul(
        smoothstep(0.55, 0.75, mid.r)
          .mul(-0.14)
          .add(smoothstep(0.72, 0.8, fine.g).mul(0.22))
          .add(fine.g.sub(0.5).mul(0.12)),
      ),
    );
    // Bedrock: slabs parted by cracks.
    shade = shade.add(
      rock.mul(
        float(1)
          .sub(smoothstep(0.02, 0.14, mid.b))
          .mul(-0.2)
          .add(mid.a.sub(0.5).mul(0.12)),
      ),
    );
    shade = shade.add(crystal.mul(fine.a.sub(0.5).mul(0.35)));
    shade = shade.add(macro.mul(0.1));

    // Broad drift between a warmer and a cooler cast, so large plains are not one colour.
    const cast = clamp(macro.mul(2.2), -0.5, 0.5).mul(float(1 - snowy * 0.6));
    const tint = vec3(cast.mul(0.14).add(1), cast.mul(0.03).add(1), cast.mul(-0.12).add(1));
    let top: Node<"vec3"> = topBase.mul(tint).mul(shade.add(1));

    // Ground that was dug or raised shows its earth.
    const earthColor = color(dugEarth[0], dugEarth[1], dugEarth[2]).mul(fine.g.sub(0.5).mul(0.6).add(1));
    top = mix(top, earthColor, dug.mul(smoothstep(0.3, 0.55, mid.r).mul(0.22).add(0.36)));

    top = edges(top.mul(treads()), mid.g.sub(0.5).mul(0.16));

    // ------------------------------------------------------------ walls
    const nRock = texture(t.noise, vec2(u.div(11), y.div(11)));
    const layerY = y.add(nRock.r.sub(0.5).mul(0.5)).add(nRock.g.sub(0.5).mul(0.14)).div(LEVEL_HEIGHT);
    const layer = floor(layerY);
    const stratum = stratumAt(layer);
    const inLayer = fract(layerY);
    const layerPx = px.div(LEVEL_HEIGHT);
    // A dark seam under each layer, a bright ledge on top of it, and a thin vein through the middle.
    const seam = band(inLayer, 0.09, layerPx);
    const ledge = band(float(1).sub(inLayer), 0.14, layerPx);
    const vein = band(abs(inLayer.sub(0.55)), 0.045, layerPx);
    // Blocks: staggered per layer, each its own shade, parted by a crack.
    const blockAt = u.add(nRock.g.sub(0.5).mul(0.5)).add(y.mul(0.12)).div(1.7).add(layer.mul(0.437));
    const blockId = floor(blockAt);
    const blockShade = fract(sin(blockId.mul(12.9898).add(layer.mul(78.233))).mul(437.5453)).sub(0.5);
    const inBlock = fract(blockAt);
    const crack = band(min(inBlock, float(1).sub(inBlock)).mul(1.7), 0.05, px).mul(smoothstep(0.25, 0.5, nRock.r));
    let rockColor: Node<"vec3"> = stratum.mul(
      blockShade
        .mul(0.22)
        .add(nRock.g.sub(0.5).mul(0.16))
        .add(1)
        .sub(seam.mul(0.28))
        .add(ledge.mul(0.16))
        .sub(vein.mul(0.12))
        .sub(crack.mul(0.26))
        .add(inBlock.sub(0.5).mul(0.1)),
    );

    // The lip: the top's own surface hanging a little over the edge, ragged underneath.
    const depth = ownInfo.g.mul(LEVEL_HEIGHT).sub(y);
    const drip = sin(u.mul(9.1))
      .mul(sin(u.mul(3.7)))
      .mul(0.4);
    const lipDepth = drip.mul(0.34).add(snowy ? 0.34 : 0.22);
    const cap = band(depth, lipDepth, px);
    rockColor = rockColor.mul(float(1).sub(band(depth.sub(lipDepth), 0.14, px).mul(0.25)));
    rockColor = mix(rockColor, topBase.mul(mix(float(1.08), float(0.86), clamp(depth.div(lipDepth), 0, 1))), cap);

    // Darker toward the foot, where it meets the lower ground.
    const footY = info.g.mul(255 * LEVEL_HEIGHT);
    const base = clamp(float(1).sub(y.sub(footY).div(0.9)), 0, 1);
    rockColor = rockColor.mul(float(1).sub(base.mul(base).mul(0.34)));

    return { top, wallColor: rockColor, earthColor };
  };

  const liteSurface = () => {
    // Everything that can be is baked (`terrain-decals.ts`): this has to fit an integrated GPU.
    const n = texture(t.noise, vec2(mix(pos.x, u, wall), mix(pos.z, y, wall)).div(13));
    const cell = texture(t.color, uvOfCell(own)).rgb;
    const earthColor = color(dugEarth[0], dugEarth[1], dugEarth[2]);
    const tile = floor(ownInfo.a.add(0.5));
    const inTile = fract(at)
      .mul(TILE - 1)
      .add(0.5);
    const tileUv = vec2(mod(tile, TILE_COLUMNS), floor(tile.div(TILE_COLUMNS)))
      .mul(TILE)
      .add(inTile);
    const decal = texture(t.decals, tileUv.div(vec2(TILE * TILE_COLUMNS, TILE * TILE_ROWS))).r.mul(255 / DECAL_ONE);
    const ground = mix(cell, earthColor, bit(ownBits, 16).mul(0.4));
    const top = ground.mul(decal.mul(n.g.sub(0.5).mul(0.18).add(1)));

    const rampY = y.add(n.r.sub(0.5).mul(0.4)).div((MAX_LEVEL + 1) * LEVEL_HEIGHT);
    const rock = texture(t.strata, vec2(0.5, rampY)).rgb.mul(n.g.sub(0.5).mul(0.35).add(1));
    const depth = ownInfo.g.mul(LEVEL_HEIGHT).sub(y).add(n.g.sub(0.5).mul(0.3));
    const wallColor = mix(rock, cell, step(depth, snowy ? 0.34 : 0.22));
    return { top, wallColor, earthColor };
  };

  const { top, wallColor, earthColor } = detail ? fullSurface() : liteSurface();

  // ------------------------------------------------------------ fresh dirt and fog
  const uvWorld = at.div(size);
  const light = texture(t.fog, uvWorld).r;
  // Fresh dirt shows only in sight: an edit in fog is not announced.
  const fresh = texture(t.fresh, uvWorld)
    .r.mul(mix(float(FRESH_TINT_STRENGTH), float(FRESH_WALL_STRENGTH), wall))
    .mul(smoothstep(0.9, 1.0, light));
  const surface = mix(mix(top, wallColor, wall), earthColor, fresh);

  const material = toonMaterial(opts.light, "terrain");
  material.colorNode = surface.mul(light);
  return material;
}
