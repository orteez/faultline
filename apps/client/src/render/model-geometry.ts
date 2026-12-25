/**
 * A loaded `.glb` mesh made ready for instancing (ADR-0016).
 *
 * The optimized files keep positions, normals and `COLOR_0` (their UVs are pruned, so the gradient atlases are
 * not sampled): RGB is the atlas gradient colour in sRGB, team strips pre-tinted with a preview colour, and A is
 * the team mask. This bakes it into one `paint` attribute: linear albedo, or, where the mask is set, the
 * gradient's grey, which the material multiplies by the owner's colour.
 */
import { hexToRgb, TEAM_COLORS, toLinear } from "@faultline/art-tokens";
import { BufferAttribute, BufferGeometry, type Matrix4 } from "three/webgpu";

/** `fl-assets placeholders` tints team strips with this colour; its strongest channel recovers the grey. */
const PREVIEW_TINT = hexToRgb(TEAM_COLORS.default[0] as string);
const PREVIEW_PEAK = Math.max(...PREVIEW_TINT);
/** How much of the gradient team areas keep: full strength dims the team colour too much to read. */
const TEAM_GRADIENT = 0.6;

export function bakeModelGeometry(source: BufferGeometry, matrix: Matrix4): BufferGeometry {
  const pos = source.getAttribute("position");
  const normal = source.getAttribute("normal");
  const color = source.getAttribute("color");
  if (!pos || !normal || !color || color.itemSize !== 4) throw new Error("model needs positions, normals and COLOR_0");
  const n = pos.count;
  const positions = new Float32Array(n * 3);
  const normals = new Float32Array(n * 3);
  const paint = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    positions.set([pos.getX(i), pos.getY(i), pos.getZ(i)], i * 3);
    normals.set([normal.getX(i), normal.getY(i), normal.getZ(i)], i * 3);
    const rgb = [color.getX(i), color.getY(i), color.getZ(i)] as const;
    if (color.getW(i) >= 0.5) {
      const grey = Math.min(1, Math.max(...rgb) / PREVIEW_PEAK);
      const [k] = toLinear([1 - TEAM_GRADIENT * (1 - grey), 0, 0]);
      paint.set([k, k, k, 1], i * 4);
    } else paint.set([...toLinear(rgb), 0], i * 4);
  }
  const out = new BufferGeometry();
  out.setAttribute("position", new BufferAttribute(positions, 3).applyMatrix4(matrix));
  out.setAttribute("normal", new BufferAttribute(normals, 3).transformDirection(matrix));
  out.setAttribute("paint", new BufferAttribute(paint, 4));
  if (source.index) out.setIndex(new BufferAttribute(Uint32Array.from(source.index.array), 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}
