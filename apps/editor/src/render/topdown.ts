/**
 * 2D top-down rendering (no three): per-cell palette colour + hillshade + overlay, objects as glyphs.
 * Used by the minimap (incremental, 1 px per cell) and the PNG preview export (N px per cell).
 */
import { CellFlag, type FaultlineMap, type MapObject } from "@faultline/map";
import { mix, type RGB, slotColor, strataColor, topColor } from "./palette.ts";

/** Fills RGBA for cells in [x0,x1)×[y0,y1) into `img` (width = m.width). */
export function paintCells(
  m: FaultlineMap,
  img: Uint8ClampedArray,
  overlay: Float32Array | null,
  x0 = 0,
  y0 = 0,
  x1 = m.width,
  y1 = m.height,
): void {
  const W = m.width;
  for (let y = Math.max(0, y0); y < Math.min(m.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
      const i = y * W + x;
      const h = m.heights[i];
      let c: RGB = topColor(
        m.meta.biome,
        m.terrain[i],
        h,
        (m.flags[i] & CellFlag.Bedrock) !== 0,
        (m.flags[i] & CellFlag.Ramp) !== 0,
      );
      // Hillshade from the north-west: lit where higher than NW neighbour, strata-tinted where a cliff drops south/east.
      const nw = x > 0 && y > 0 ? m.heights[i - W - 1] : h;
      const s = x < W - 1 && y < m.height - 1 ? m.heights[i + W + 1] : h;
      if (h > nw) c = mix(c, [1, 1, 0.95], 0.18);
      else if (h < nw) c = mix(c, [0, 0, 0.05], 0.28);
      if (h > s + 1) c = mix(c, strataColor(m.meta.biome, h - 1), 0.55);
      if (overlay && overlay[i * 4 + 3] > 0)
        c = mix(c, [overlay[i * 4], overlay[i * 4 + 1], overlay[i * 4 + 2]], overlay[i * 4 + 3]);
      const o = i * 4;
      img[o] = c[0] * 255;
      img[o + 1] = c[1] * 255;
      img[o + 2] = c[2] * 255;
      img[o + 3] = 255;
    }
  }
}

function css(c: number): string {
  return `#${c.toString(16).padStart(6, "0")}`;
}

/** Draws object glyphs on a 2D context where 1 cell = `s` px. */
export function drawObjects(
  ctx: CanvasRenderingContext2D,
  objects: readonly MapObject[],
  s: number,
  selectedId?: string | null,
): void {
  ctx.save();
  ctx.lineWidth = Math.max(1, s * 0.35);
  for (const o of objects) {
    const x = (o.pos.x + 0.5) * s;
    const y = (o.pos.y + 0.5) * s;
    ctx.beginPath();
    switch (o.kind) {
      case "startHub":
        ctx.fillStyle = css(slotColor(o.slot));
        ctx.strokeStyle = "#fff";
        hex(ctx, x, y, Math.max(3, s * 4));
        ctx.fill();
        ctx.stroke();
        if (s >= 3) {
          ctx.fillStyle = "#fff";
          ctx.font = `bold ${Math.max(9, s * 3)}px system-ui, sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(o.slot + 1), x, y);
        }
        break;
      case "expansionPad":
        ctx.strokeStyle = "#f4f8ff";
        hex(ctx, x, y, Math.max(2.5, s * 3.5));
        ctx.stroke();
        break;
      case "resourceNode":
        ctx.fillStyle = "#ffd23a";
        ctx.moveTo(x, y - Math.max(2, s * 1.6));
        ctx.lineTo(x + Math.max(2, s * 1.6), y);
        ctx.lineTo(x, y + Math.max(2, s * 1.6));
        ctx.lineTo(x - Math.max(2, s * 1.6), y);
        ctx.closePath();
        ctx.fill();
        break;
      case "controlPoint":
        ctx.strokeStyle = "#ff6ad5";
        ctx.arc(x, y, Math.max(2, o.radius * s), 0, Math.PI * 2);
        ctx.stroke();
        break;
      case "disasterZone":
        ctx.strokeStyle = "rgba(255,74,28,0.9)";
        ctx.setLineDash([Math.max(2, s * 2), Math.max(2, s * 2)]);
        ctx.arc(x, y, Math.max(2, o.radius * s), 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        break;
      case "prop":
        ctx.fillStyle =
          o.prop === "tree"
            ? "#1f6b30"
            : o.prop === "crystal_rock"
              ? "#c17bff"
              : o.prop === "bridge"
                ? "#b08355"
                : "#8a8070";
        ctx.fillRect(x - Math.max(1, s * 0.7), y - Math.max(1, s * 0.7), Math.max(2, s * 1.4), Math.max(2, s * 1.4));
        break;
    }
    if (o.id === selectedId) {
      ctx.beginPath();
      ctx.strokeStyle = "#ffd23a";
      ctx.lineWidth = 2;
      ctx.arc(x, y, Math.max(5, s * 5), 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = Math.max(1, s * 0.35);
    }
  }
  ctx.restore();
}

function hex(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  for (let k = 0; k < 6; k++) {
    const a = (Math.PI / 3) * k + Math.PI / 6;
    if (k === 0) ctx.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
    else ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
  }
  ctx.closePath();
}

/** Full preview image (PNG export / map thumbnails). */
export function renderPreview(m: FaultlineMap, pxPerCell = 4, overlay: Float32Array | null = null): HTMLCanvasElement {
  const base = document.createElement("canvas");
  base.width = m.width;
  base.height = m.height;
  const bctx = base.getContext("2d") as CanvasRenderingContext2D;
  const img = bctx.createImageData(m.width, m.height);
  paintCells(m, img.data, overlay);
  bctx.putImageData(img, 0, 0);
  const out = document.createElement("canvas");
  out.width = m.width * pxPerCell;
  out.height = m.height * pxPerCell;
  const ctx = out.getContext("2d") as CanvasRenderingContext2D;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(base, 0, 0, out.width, out.height);
  drawObjects(ctx, m.objects, pxPerCell);
  return out;
}
