/**
 * Toon lighting from the art tokens (ADR-0007), in TSL so it runs on WebGPU and WebGL2.
 *
 * The sun light is white with intensity 1, so the colour three hands to `direct` is just the shadow factor.
 * Sunlit flat ground shows its albedo, tinted by the sun; everything else is a band of the ramp below it, down
 * to the shadow fill, which takes the biome's cool ambient colour.
 */
import {
  type BiomePalette,
  hexToRgb,
  LIGHT_RIG,
  type Rgb,
  TOON_RAMPS,
  type ToonRamp,
  toLinear,
} from "@faultline/art-tokens";
import {
  clamp,
  diffuseColor,
  dot,
  float,
  max,
  mix,
  normalView,
  positionViewDirection,
  smoothstep,
  vec3,
} from "three/tsl";
import { LightingModel, MeshToonNodeMaterial, type Node } from "three/webgpu";

const RAMP = TOON_RAMPS.vanguard;

/** The ramp's light multiplier at `nDotL` (0..1). */
export function rampValue(nDotL: number, ramp: ToonRamp = RAMP): number {
  let v: number = ramp.stops[0].value;
  for (let i = 1; i < ramp.stops.length; i++) {
    const stop = ramp.stops[i] as ToonRamp["stops"][number];
    const t = Math.min(1, Math.max(0, (nDotL - stop.at + ramp.softness) / (2 * ramp.softness)));
    v += (stop.value - (ramp.stops[i - 1] as ToonRamp["stops"][number]).value) * t * t * (3 - 2 * t);
  }
  return v;
}

/** Hue of `hex` pulled from white by `amount`, at unit luminance, so it tints without changing brightness. */
export function lightTint(hex: string, amount: number): Rgb {
  const c = toLinear(hexToRgb(hex));
  const m = c.map((v) => 1 + (v - 1) * amount) as unknown as Rgb;
  const lum = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
  return [m[0] / lum, m[1] / lum, m[2] / lum];
}

export interface ToonLight {
  sun: Rgb;
  shade: Rgb;
}

export function biomeLight(biome: BiomePalette): ToonLight {
  const k = biome.exposure;
  const scale = (c: Rgb): Rgb => [c[0] * k, c[1] * k, c[2] * k];
  return {
    sun: scale(lightTint(biome.sun, LIGHT_RIG.sunTint)),
    shade: scale(lightTint(biome.ambient, biome.shadeTint ?? LIGHT_RIG.shadeTint)),
  };
}

interface ToonOptions {
  fill: number;
  rim: boolean;
  ramp: ToonRamp;
}

class ToonModel extends LightingModel {
  private readonly light: ToonLight;
  private readonly opts: ToonOptions;

  constructor(light: ToonLight, opts: ToonOptions) {
    super();
    this.light = light;
    this.opts = opts;
  }

  override direct({ lightDirection, lightColor, reflectedLight }: Parameters<LightingModel["direct"]>[0]): void {
    const nDotL = clamp(dot(normalView, lightDirection as Node<"vec3">), 0, 1);
    const bands = this.opts.ramp;
    let ramp: Node<"float"> = float(bands.stops[0].value);
    for (let i = 1; i < bands.stops.length; i++) {
      const stop = bands.stops[i] as ToonRamp["stops"][number];
      const step = stop.value - (bands.stops[i - 1] as ToonRamp["stops"][number]).value;
      ramp = ramp.add(smoothstep(stop.at - bands.softness, stop.at + bands.softness, nDotL).mul(step));
    }
    const flat = rampValue(Math.sin((LIGHT_RIG.sunElevationDeg * Math.PI) / 180), bands);
    const shadow = (lightColor as Node<"vec3">).r;
    const sunlit = max(ramp.div(flat), this.opts.fill).sub(this.opts.fill).mul(shadow);
    // Brightness is the ramp's; the hue goes from the cool fill to the warm sun as the sun's share grows.
    const share = clamp(sunlit.div(1 - this.opts.fill), 0, 1);
    const lit = mix(vec3(...this.light.shade), vec3(...this.light.sun), share).mul(sunlit.add(this.opts.fill));
    let out: Node<"vec3"> = diffuseColor.rgb.mul(lit);
    if (this.opts.rim) {
      const facing = clamp(dot(normalView, positionViewDirection), 0, 1);
      const rim = float(1)
        .sub(facing)
        .pow(bands.rim.power)
        .mul(bands.rim.strength * LIGHT_RIG.rimScale);
      out = out.add(vec3(...toLinear(hexToRgb(bands.rim.color))).mul(rim.mul(shadow.mul(0.7).add(0.3))));
    }
    (reflectedLight as unknown as { directDiffuse: Node<"vec3"> }).directDiffuse.addAssign(out);
  }
}

class ToonMaterial extends MeshToonNodeMaterial {
  private readonly light: ToonLight;
  private readonly opts: ToonOptions;

  constructor(light: ToonLight, opts: ToonOptions) {
    super();
    this.light = light;
    this.opts = opts;
  }

  override setupLightingModel(): ToonModel {
    return new ToonModel(this.light, this.opts);
  }

  override customProgramCacheKey(): string {
    // The base key covers the material's own nodes: without it two toon materials would share one shader.
    return `${super.customProgramCacheKey()}:toon:${this.light.sun}:${this.light.shade}:${this.opts.fill}:${this.opts.rim}:${this.opts.ramp.stops.map((s) => `${s.at},${s.value}`)}:${this.opts.ramp.rim.color}`;
  }
}

export function toonMaterial(light: ToonLight, kind: "terrain" | "unit", ramp: ToonRamp = RAMP): MeshToonNodeMaterial {
  return new ToonMaterial(light, {
    fill: kind === "unit" ? LIGHT_RIG.unitShadowFill : LIGHT_RIG.terrainShadowFill,
    rim: kind === "unit",
    ramp,
  });
}
