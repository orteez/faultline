/**
 * Color math for art tokens. Pure functions, no dependencies, safe for the client bundle
 * (renderer uses these to build uniforms) and for the Node asset tools.
 *
 * Conventions: hex strings are sRGB `#rrggbb`. "rgb" tuples are sRGB in 0..1 unless named `linear`.
 */

export type Rgb = readonly [number, number, number];
export type Rgba = readonly [number, number, number, number];
export type Lab = readonly [number, number, number];

export type CvdKind = "deuteranopia" | "protanopia" | "tritanopia";

const HEX_RE = /^#([0-9a-f]{6})$/i;

export function isHex(s: string): boolean {
  return HEX_RE.test(s);
}

/** `#rrggbb` -> sRGB 0..1 */
export function hexToRgb(hex: string): Rgb {
  const m = HEX_RE.exec(hex);
  if (!m) throw new Error(`invalid hex color: ${hex}`);
  const n = Number.parseInt(m[1] as string, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** `#rrggbb` -> sRGB 0..255 integers */
export function hexToRgb8(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex);
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((c) =>
      Math.round(clamp01(c) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(c: number): number {
  const x = clamp01(c);
  return x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
}

export function toLinear(rgb: Rgb): Rgb {
  return [srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])];
}

export function fromLinear(lin: Rgb): Rgb {
  return [linearToSrgb(lin[0]), linearToSrgb(lin[1]), linearToSrgb(lin[2])];
}

/** Linear interpolation of two hex colors in linear-light space; returns sRGB 0..1. */
export function mixHex(a: string, b: string, t: number): Rgb {
  const la = toLinear(hexToRgb(a));
  const lb = toLinear(hexToRgb(b));
  return fromLinear([la[0] + (lb[0] - la[0]) * t, la[1] + (lb[1] - la[1]) * t, la[2] + (lb[2] - la[2]) * t]);
}

/** Scale brightness in linear space (k < 1 darkens). Returns sRGB 0..1. */
export function shadeHex(hex: string, k: number): Rgb {
  const l = toLinear(hexToRgb(hex));
  return fromLinear([l[0] * k, l[1] * k, l[2] * k]);
}

/** Relative luminance (WCAG). */
export function luminance(hex: string): number {
  const [r, g, b] = toLinear(hexToRgb(hex));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// ---------------------------------------------------------------- OKLab

export function linearToOklab(lin: Rgb): Lab {
  const [r, g, b] = lin;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function hexToOklab(hex: string): Lab {
  return linearToOklab(toLinear(hexToRgb(hex)));
}

export function deltaEOk(a: Lab, b: Lab): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

// ---------------------------------------------------------------- CIELAB / CIEDE2000

const D65 = [0.95047, 1, 1.08883] as const;

export function linearToLab(lin: Rgb): Lab {
  const [r, g, b] = lin;
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / D65[0];
  const y = (0.2126729 * r + 0.7151522 * g + 0.072175 * b) / D65[1];
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / D65[2];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function hexToLab(hex: string): Lab {
  return linearToLab(toLinear(hexToRgb(hex)));
}

const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;

/** CIEDE2000 color difference (kL = kC = kH = 1). Sharma et al. 2005 reference implementation. */
export function ciede2000(lab1: Lab, lab2: Lab): number {
  const [L1, a1, b1] = lab1;
  const [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const hp = (a: number, b: number) => {
    if (a === 0 && b === 0) return 0;
    const h = deg(Math.atan2(b, a));
    return h < 0 ? h + 360 : h;
  };
  const h1p = hp(a1p, b1);
  const h2p = hp(a2p, b2);
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
    else if (h1p + h2p < 360) hbarp = (h1p + h2p + 360) / 2;
    else hbarp = (h1p + h2p - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos(rad(hbarp - 30)) +
    0.24 * Math.cos(rad(2 * hbarp)) +
    0.32 * Math.cos(rad(3 * hbarp + 6)) -
    0.2 * Math.cos(rad(4 * hbarp - 63));
  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbarp ** 7 / (Cbarp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbarp - 50) ** 2) / Math.sqrt(20 + (Lbarp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbarp;
  const Sh = 1 + 0.015 * Cbarp * T;
  const Rt = -Math.sin(rad(2 * dTheta)) * Rc;
  return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh));
}

export function deltaE2000Hex(a: string, b: string): number {
  return ciede2000(hexToLab(a), hexToLab(b));
}

// ---------------------------------------------------------------- color vision deficiency simulation

/**
 * Machado, Oliveira & Fernandes (2009), severity 1.0, applied to linear RGB.
 * Used by tests and the accessibility preview to verify colorblind-safe palettes.
 */
const CVD_MATRICES: Record<CvdKind, readonly number[]> = {
  protanopia: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deuteranopia: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritanopia: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};

export function simulateCvdLinear(lin: Rgb, kind: CvdKind): Rgb {
  const m = CVD_MATRICES[kind];
  const [r, g, b] = lin;
  return [
    clamp01((m[0] as number) * r + (m[1] as number) * g + (m[2] as number) * b),
    clamp01((m[3] as number) * r + (m[4] as number) * g + (m[5] as number) * b),
    clamp01((m[6] as number) * r + (m[7] as number) * g + (m[8] as number) * b),
  ];
}

export function simulateCvdHex(hex: string, kind: CvdKind | "normal"): string {
  if (kind === "normal") return hex.toLowerCase();
  return rgbToHex(fromLinear(simulateCvdLinear(toLinear(hexToRgb(hex)), kind)));
}

/** CIEDE2000 between two colors as perceived under a vision type. */
export function perceivedDeltaE(a: string, b: string, vision: CvdKind | "normal"): number {
  if (vision === "normal") return deltaE2000Hex(a, b);
  const la = linearToLab(simulateCvdLinear(toLinear(hexToRgb(a)), vision));
  const lb = linearToLab(simulateCvdLinear(toLinear(hexToRgb(b)), vision));
  return ciede2000(la, lb);
}

/** Smallest pairwise difference in a palette under a vision type, with the offending pair. */
export function minPairwiseDeltaE(
  colors: readonly string[],
  vision: CvdKind | "normal",
): { min: number; pair: [number, number] } {
  let min = Number.POSITIVE_INFINITY;
  let pair: [number, number] = [0, 0];
  for (let i = 0; i < colors.length; i++) {
    for (let j = i + 1; j < colors.length; j++) {
      const d = perceivedDeltaE(colors[i] as string, colors[j] as string, vision);
      if (d < min) {
        min = d;
        pair = [i, j];
      }
    }
  }
  return { min, pair };
}
