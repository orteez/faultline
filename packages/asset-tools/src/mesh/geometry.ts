/**
 * Procedural low-poly geometry for placeholder art. Unit-sized primitives (fit in [-0.5, 0.5]^3,
 * Y up) plus a tiny affine-matrix toolkit. Everything is deterministic (no randomness here).
 */

export type Vec3 = [number, number, number];
/** Column-major 4x4 (glTF/three convention). */
export type Mat4 = number[];

export interface Geo {
  pos: number[];
  nrm: number[];
  idx: number[];
}

// ---------------------------------------------------------------- vectors / matrices

export const v3 = {
  add: (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k],
  len: (a: Vec3) => Math.hypot(a[0], a[1], a[2]),
  norm: (a: Vec3): Vec3 => {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  },
  cross: (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  dot: (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  lerp: (a: Vec3, b: Vec3, t: number): Vec3 => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ],
};

export function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += (a[k * 4 + r] as number) * (b[c * 4 + k] as number);
      o[c * 4 + r] = s;
    }
  return o;
}

export const identity = (): Mat4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Basis matrix from three column axes + translation. */
export function basis(x: Vec3, y: Vec3, z: Vec3, t: Vec3 = [0, 0, 0]): Mat4 {
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, t[0], t[1], t[2], 1];
}

/** T * Rz*Ry*Rx (degrees, XYZ intrinsic) * S */
export function trs(t: Vec3 = [0, 0, 0], rDeg: Vec3 = [0, 0, 0], s: Vec3 | number = 1): Mat4 {
  const sc: Vec3 = typeof s === "number" ? [s, s, s] : s;
  const [rx, ry, rz] = rDeg.map((d) => (d * Math.PI) / 180) as Vec3;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  // R = Rz * Ry * Rx
  const r = [
    cz * cy,
    sz * cy,
    -sy,
    cz * sy * sx - sz * cx,
    sz * sy * sx + cz * cx,
    cy * sx,
    cz * sy * cx + sz * sx,
    sz * sy * cx - cz * sx,
    cy * cx,
  ];
  return [
    (r[0] as number) * sc[0],
    (r[1] as number) * sc[0],
    (r[2] as number) * sc[0],
    0,
    (r[3] as number) * sc[1],
    (r[4] as number) * sc[1],
    (r[5] as number) * sc[1],
    0,
    (r[6] as number) * sc[2],
    (r[7] as number) * sc[2],
    (r[8] as number) * sc[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

/** Transform that maps the unit Y-axis primitive (centered, height 1) onto segment a->b with given thickness. */
export function along(a: Vec3, b: Vec3, thickX: number, thickZ = thickX): Mat4 {
  const d = v3.sub(b, a);
  const len = v3.len(d);
  const y = v3.norm(d);
  const ref: Vec3 = Math.abs(y[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
  const x = v3.norm(v3.cross(ref, y));
  const z = v3.cross(x, y);
  const mid = v3.lerp(a, b, 0.5);
  return basis(v3.scale(x, thickX), v3.scale(y, len), v3.scale(z, thickZ), mid);
}

export function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const [x, y, z] = p;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

/** Normal transform via inverse-transpose of the 3x3 (cofactor form; scale-safe). */
export function transformNormal(m: Mat4, n: Vec3): Vec3 {
  const a = m[0] as number;
  const b = m[4] as number;
  const c = m[8] as number;
  const d = m[1] as number;
  const e = m[5] as number;
  const f = m[9] as number;
  const g = m[2] as number;
  const h = m[6] as number;
  const i = m[10] as number;
  // cofactor matrix = det * inverse-transpose
  const C = [
    e * i - f * h,
    -(d * i - f * g),
    d * h - e * g,
    -(b * i - c * h),
    a * i - c * g,
    -(a * h - b * g),
    b * f - c * e,
    -(a * f - c * d),
    a * e - b * d,
  ];
  const det = a * (C[0] as number) + b * (C[1] as number) + c * (C[2] as number);
  const s = det < 0 ? -1 : 1;
  return v3.norm([
    s * ((C[0] as number) * n[0] + (C[3] as number) * n[1] + (C[6] as number) * n[2]),
    s * ((C[1] as number) * n[0] + (C[4] as number) * n[1] + (C[7] as number) * n[2]),
    s * ((C[2] as number) * n[0] + (C[5] as number) * n[1] + (C[8] as number) * n[2]),
  ]);
}

export function isMirroring(m: Mat4): boolean {
  const x: Vec3 = [m[0] as number, m[1] as number, m[2] as number];
  const y: Vec3 = [m[4] as number, m[5] as number, m[6] as number];
  const z: Vec3 = [m[8] as number, m[9] as number, m[10] as number];
  return v3.dot(v3.cross(x, y), z) < 0;
}

// ---------------------------------------------------------------- primitives

/** Grid on a cube face, used by box and roundedBox. */
function cubeGrid(n: number, project: (p: Vec3) => { p: Vec3; n: Vec3 }): Geo {
  const g: Geo = { pos: [], nrm: [], idx: [] };
  const faces: [Vec3, Vec3, Vec3][] = [
    [
      [1, 0, 0],
      [0, 0, -1],
      [0, 1, 0],
    ],
    [
      [-1, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
    ],
    [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, -1],
    ],
    [
      [0, -1, 0],
      [1, 0, 0],
      [0, 0, 1],
    ],
    [
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [
      [0, 0, -1],
      [-1, 0, 0],
      [0, 1, 0],
    ],
  ];
  for (const [nn, u, v] of faces) {
    const base = g.pos.length / 3;
    for (let j = 0; j <= n; j++)
      for (let i = 0; i <= n; i++) {
        const a = i / n - 0.5;
        const b = j / n - 0.5;
        const p: Vec3 = [
          nn[0] * 0.5 + u[0] * a + v[0] * b,
          nn[1] * 0.5 + u[1] * a + v[1] * b,
          nn[2] * 0.5 + u[2] * a + v[2] * b,
        ];
        const r = project(p);
        g.pos.push(...r.p);
        g.nrm.push(...(r.n[0] === 0 && r.n[1] === 0 && r.n[2] === 0 ? nn : r.n));
      }
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const a = base + j * (n + 1) + i;
        const b = a + 1;
        const c = a + n + 1;
        const d = c + 1;
        g.idx.push(a, b, d, a, d, c);
      }
  }
  return g;
}

export function box(): Geo {
  return cubeGrid(1, (p) => ({ p, n: [0, 0, 0] }));
}

/**
 * Chamfered/rounded box: subdivided cube whose vertices are pushed onto a rounded shell of
 * radius r (fraction of size). With flat shading this reads as a hard-edged bevel (Vanguard).
 */
export function roundedBox(n: number, r = 0.15): Geo {
  const inner = 0.5 - r;
  const clamp = (x: number) => Math.max(-inner, Math.min(inner, x));
  return cubeGrid(Math.max(2, n), (p) => {
    const c: Vec3 = [clamp(p[0]), clamp(p[1]), clamp(p[2])];
    const d = v3.sub(p, c);
    const l = v3.len(d);
    if (l < 1e-9) return { p, n: [0, 0, 0] };
    const nn = v3.scale(d, 1 / l);
    return { p: v3.add(c, v3.scale(nn, r)), n: nn };
  });
}

/** Cylinder/cone frustum along Y, height 1, radii are fractions (0.5 = unit diameter). */
export function cylinder(segs: number, rTop = 0.5, rBot = 0.5, caps = true): Geo {
  const s = Math.max(3, segs);
  const g: Geo = { pos: [], nrm: [], idx: [] };
  const slope = (rBot - rTop) / 1;
  for (let i = 0; i <= s; i++) {
    const a = (i / s) * Math.PI * 2;
    const cx = Math.cos(a);
    const sz = Math.sin(a);
    const n = v3.norm([cx, slope, sz]);
    g.pos.push(cx * rBot, -0.5, sz * rBot, cx * rTop, 0.5, sz * rTop);
    g.nrm.push(...n, ...n);
  }
  for (let i = 0; i < s; i++) {
    const a = i * 2;
    g.idx.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }
  if (caps) {
    for (const [y, r, ny] of [
      [0.5, rTop, 1],
      [-0.5, rBot, -1],
    ] as const) {
      if (r <= 1e-6) continue;
      const c = g.pos.length / 3;
      g.pos.push(0, y, 0);
      g.nrm.push(0, ny, 0);
      for (let i = 0; i < s; i++) {
        const a = (i / s) * Math.PI * 2;
        g.pos.push(Math.cos(a) * r, y, Math.sin(a) * r);
        g.nrm.push(0, ny, 0);
      }
      for (let i = 0; i < s; i++) {
        const a = c + 1 + i;
        const b = c + 1 + ((i + 1) % s);
        if (ny > 0) g.idx.push(c, b, a);
        else g.idx.push(c, a, b);
      }
    }
  }
  return g;
}

/** UV sphere radius 0.5. `top`/`bottom` in 0..1 allow hemispheres (domes). */
export function sphere(segs: number, rings: number, from = 0, to = 1): Geo {
  const s = Math.max(3, segs);
  const r = Math.max(2, rings);
  const g: Geo = { pos: [], nrm: [], idx: [] };
  for (let j = 0; j <= r; j++) {
    const phi = Math.PI * (1 - (from + (to - from) * (j / r))); // from bottom (pi) to top (0)
    for (let i = 0; i <= s; i++) {
      const th = (i / s) * Math.PI * 2;
      const n: Vec3 = [Math.sin(phi) * Math.cos(th), Math.cos(phi), Math.sin(phi) * Math.sin(th)];
      g.pos.push(n[0] * 0.5, n[1] * 0.5, n[2] * 0.5);
      g.nrm.push(...n);
    }
  }
  for (let j = 0; j < r; j++)
    for (let i = 0; i < s; i++) {
      const a = j * (s + 1) + i;
      const b = a + s + 1;
      g.idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  return dropDegenerate(g);
}

/** Capsule along Y, total height 1, radius rad (<= 0.5). */
export function capsule(segs: number, rings: number, rad = 0.25): Geo {
  const s = Math.max(3, segs);
  const hr = Math.max(1, Math.floor(rings / 2));
  const g: Geo = { pos: [], nrm: [], idx: [] };
  const half = 0.5 - rad;
  // rows: bottom hemisphere (pole -> equator), top hemisphere (equator -> pole)
  const rows: { y: number; phi: number }[] = [];
  for (let j = 0; j <= hr; j++) rows.push({ y: -half, phi: Math.PI - (j / hr) * (Math.PI / 2) });
  for (let j = 0; j <= hr; j++) rows.push({ y: half, phi: Math.PI / 2 - (j / hr) * (Math.PI / 2) });
  for (const row of rows) {
    for (let i = 0; i <= s; i++) {
      const th = (i / s) * Math.PI * 2;
      const n: Vec3 = [Math.sin(row.phi) * Math.cos(th), Math.cos(row.phi), Math.sin(row.phi) * Math.sin(th)];
      g.pos.push(n[0] * rad, row.y + n[1] * rad, n[2] * rad);
      g.nrm.push(...n);
    }
  }
  for (let j = 0; j < rows.length - 1; j++)
    for (let i = 0; i < s; i++) {
      const a = j * (s + 1) + i;
      const b = a + s + 1;
      g.idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  return dropDegenerate(g);
}

/** Crystal: n-gon prism with a pointed top and short pointed bottom, height 1. */
export function crystal(sides: number): Geo {
  const s = Math.max(3, sides);
  const g: Geo = { pos: [], nrm: [], idx: [] };
  const ring = (y: number, r: number) => {
    const base = g.pos.length / 3;
    for (let i = 0; i < s; i++) {
      const a = (i / s) * Math.PI * 2;
      g.pos.push(Math.cos(a) * r, y, Math.sin(a) * r);
      g.nrm.push(Math.cos(a), 0, Math.sin(a));
    }
    return base;
  };
  const b0 = ring(-0.35, 0.3);
  const b1 = ring(0.2, 0.3);
  const top = g.pos.length / 3;
  g.pos.push(0, 0.5, 0);
  g.nrm.push(0, 1, 0);
  const bot = top + 1;
  g.pos.push(0, -0.5, 0);
  g.nrm.push(0, -1, 0);
  for (let i = 0; i < s; i++) {
    const j = (i + 1) % s;
    g.idx.push(b0 + i, b1 + i, b1 + j, b0 + i, b1 + j, b0 + j);
    g.idx.push(b1 + i, top, b1 + j);
    g.idx.push(b0 + i, b0 + j, bot);
  }
  return g;
}

/** Remove zero-area triangles (sphere poles) to keep triangle counts honest. */
export function dropDegenerate(g: Geo): Geo {
  const idx: number[] = [];
  const P = (i: number): Vec3 => [g.pos[i * 3] as number, g.pos[i * 3 + 1] as number, g.pos[i * 3 + 2] as number];
  for (let t = 0; t < g.idx.length; t += 3) {
    const a = P(g.idx[t] as number);
    const b = P(g.idx[t + 1] as number);
    const c = P(g.idx[t + 2] as number);
    if (v3.len(v3.cross(v3.sub(b, a), v3.sub(c, a))) > 1e-10)
      idx.push(g.idx[t] as number, g.idx[t + 1] as number, g.idx[t + 2] as number);
  }
  return { pos: g.pos, nrm: g.nrm, idx };
}

export function triangleCount(g: Geo): number {
  return g.idx.length / 3;
}

/** Deterministic hash of a 3D point -> [0, 1). Same position => same value (keeps seams closed). */
export function hash3(p: Vec3, seed: number): number {
  let h = (seed * 0x9e3779b1) >>> 0;
  for (const c of p) {
    h = Math.imul(h ^ (Math.round(c * 4096) | 0), 0x85ebca6b) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
  }
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Radially displace vertices by +-amount (fraction of radius) with position-hashed noise. */
export function jitter(g: Geo, seed: number, amount: number): Geo {
  const pos = g.pos.slice();
  for (let i = 0; i < pos.length; i += 3) {
    const p: Vec3 = [pos[i] as number, pos[i + 1] as number, pos[i + 2] as number];
    const k = 1 + (hash3(p, seed) * 2 - 1) * amount;
    pos[i] = p[0] * k;
    pos[i + 1] = p[1] * k;
    pos[i + 2] = p[2] * k;
  }
  return { pos, nrm: g.nrm, idx: g.idx };
}
