/**
 * Fits the sun's orthographic shadow camera to the ground in view. Pure (three-free).
 *
 * The box is sized in light space, so whatever casts onto a visible point projects inside it too. Its size
 * depends only on the camera's pose, and its centre moves in whole shadow texels, so edges do not crawl
 * while the camera pans.
 */
export type Vec3 = readonly [number, number, number];

export interface ViewRay {
  origin: Vec3;
  dir: Vec3;
}

export interface LightBasis {
  /** Unit vector toward the sun. */
  toSun: Vec3;
  right: Vec3;
  up: Vec3;
}

export interface ShadowFit {
  /** World point the shadow camera looks at. */
  target: Vec3;
  /** World position of the shadow camera. */
  position: Vec3;
  halfWidth: number;
  halfHeight: number;
  near: number;
  far: number;
  /** World size of one shadow texel (the larger axis). */
  texel: number;
}

export interface Ground {
  width: number;
  depth: number;
  /** Lowest and highest points that cast or receive (m). */
  minY: number;
  maxY: number;
}

/** Box half-sizes grow in these steps, so that float noise in the camera pose cannot resize texels. */
const SIZE_STEP = 4;
const DEPTH_MARGIN = 4;

const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Basis of a camera looking along -toSun with +Y up, as three's `lookAt` builds it. */
export function lightBasis(azimuthDeg: number, elevationDeg: number): LightBasis {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const toSun: Vec3 = [Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)];
  const len = Math.hypot(toSun[2], toSun[0]);
  const right: Vec3 = [toSun[2] / len, 0, -toSun[0] / len];
  const up: Vec3 = [
    toSun[1] * right[2] - toSun[2] * right[1],
    toSun[2] * right[0] - toSun[0] * right[2],
    toSun[0] * right[1] - toSun[1] * right[0],
  ];
  return { toSun, right, up };
}

interface Span {
  lo: number;
  hi: number;
}

function span(points: readonly Vec3[], axis: Vec3): Span {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    const v = dot(p, axis);
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return { lo, hi };
}

/**
 * `rays` are the four corners of the view frustum. Returns the box covering every visible point of the map
 * between `minY` and `maxY`.
 */
export function fitShadow(
  rays: readonly ViewRay[],
  ground: Ground,
  basis: LightBasis,
  mapSize: number,
  maxDistance: number,
): ShadowFit {
  const seen: Vec3[] = [];
  for (const { origin, dir } of rays) {
    for (const y of [ground.minY, ground.maxY]) {
      const t = dir[1] < -1e-6 ? Math.min(maxDistance, (y - origin[1]) / dir[1]) : maxDistance;
      seen.push([origin[0] + dir[0] * t, y, origin[2] + dir[2] * t]);
    }
  }
  const map: Vec3[] = [];
  for (const x of [0, ground.width])
    for (const y of [ground.minY, ground.maxY]) for (const z of [0, ground.depth]) map.push([x, y, z]);

  const axis = (a: Vec3): { centre: number; half: number; texel: number } => {
    const view = span(seen, a);
    const all = span(map, a);
    const viewHalf = Math.ceil((view.hi - view.lo) / 2 / SIZE_STEP) * SIZE_STEP;
    const mapHalf = Math.ceil((all.hi - all.lo) / 2 / SIZE_STEP) * SIZE_STEP;
    const core = Math.min(viewHalf, mapHalf);
    // One spare texel on each side absorbs the snap.
    const half = (core * mapSize) / (mapSize - 2);
    const texel = (2 * half) / mapSize;
    const mid =
      viewHalf >= mapHalf
        ? (all.lo + all.hi) / 2
        : Math.min(all.hi - core, Math.max(all.lo + core, (view.lo + view.hi) / 2));
    return { centre: Math.round(mid / texel) * texel, half, texel };
  };

  const u = axis(basis.right);
  const v = axis(basis.up);
  const depth = span(map, basis.toSun);
  const at = (w: number): Vec3 => [
    basis.right[0] * u.centre + basis.up[0] * v.centre + basis.toSun[0] * w,
    basis.right[1] * u.centre + basis.up[1] * v.centre + basis.toSun[1] * w,
    basis.right[2] * u.centre + basis.up[2] * v.centre + basis.toSun[2] * w,
  ];
  return {
    target: at(depth.lo),
    position: at(depth.hi + DEPTH_MARGIN),
    halfWidth: u.half,
    halfHeight: v.half,
    near: 0.5,
    far: depth.hi - depth.lo + 2 * DEPTH_MARGIN,
    texel: Math.max(u.texel, v.texel),
  };
}
