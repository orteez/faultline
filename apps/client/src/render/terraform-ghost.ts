/**
 * Terraform preview ghost & floating tooltip (FL-031):
 * - Renders a per-cell height-conforming preview over the (2r+1)² brush footprint.
 * - Coloured emerald green when valid, crimson red when rejected (matching `TerraformPreviewer`).
 * - Shows a cursor-following tooltip with mode, Supply cost, and rejection reason.
 */
import { clampHeight, TERRAFORM_RAMP_DELTA } from "@faultline/sim";
import { BoxGeometry, Color, Group, Mesh, MeshBasicNodeMaterial, type Scene } from "three/webgpu";
import type { PreviewSummary } from "../input/terraform-preview.ts";
import { CELL_SIZE, LEVEL_HEIGHT } from "../terrain-mesh.ts";

const VALID_COLOR = new Color(0x2ee88a);
const INVALID_COLOR = new Color(0xff3b3b);

export class TerraformGhost {
  private readonly group = new Group();
  private readonly cells: Mesh[] = [];
  private readonly mat: MeshBasicNodeMaterial;
  private readonly radius: number;
  private readonly tooltip: HTMLDivElement | null;

  constructor(scene: Scene, radius = 1, parentEl?: HTMLElement | null) {
    this.radius = radius;
    this.mat = new MeshBasicNodeMaterial({
      color: VALID_COLOR,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
    });
    const side = radius * 2 + 1;
    const geom = new BoxGeometry(CELL_SIZE * 0.94, 0.28, CELL_SIZE * 0.94);
    for (let i = 0; i < side * side; i++) {
      const m = new Mesh(geom, this.mat);
      this.group.add(m);
      this.cells.push(m);
    }
    this.group.visible = false;
    scene.add(this.group);

    if (typeof document !== "undefined") {
      const el = document.createElement("div");
      el.className = "fl-terraform-tooltip";
      Object.assign(el.style, {
        position: "fixed",
        zIndex: "20",
        pointerEvents: "none",
        padding: "4px 8px",
        borderRadius: "5px",
        font: "600 12px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace",
        whiteSpace: "nowrap",
        boxShadow: "0 2px 8px rgb(0 0 0 / 45%)",
        display: "none",
      });
      (parentEl ?? document.body).appendChild(el);
      this.tooltip = el;
    } else {
      this.tooltip = null;
    }
  }

  hide(): void {
    this.group.visible = false;
    if (this.tooltip) this.tooltip.style.display = "none";
  }

  /**
   * Positions the per-cell ghost at `(cx, cy)` showing the target height (or ramp slab),
   * tints green/red from `preview.ok`, and updates the floating cursor tooltip.
   */
  show(
    cx: number,
    cy: number,
    delta: number,
    preview: PreviewSummary,
    heights: Uint8Array,
    width: number,
    height: number,
    cursorX: number,
    cursorY: number,
  ): void {
    this.group.visible = true;
    this.mat.color.copy(preview.ok ? VALID_COLOR : INVALID_COLOR);
    this.mat.opacity = preview.ok ? 0.42 : 0.52;

    const r = this.radius;
    let idx = 0;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const mesh = this.cells[idx++] as Mesh;
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) {
          mesh.visible = false;
          continue;
        }
        mesh.visible = true;
        const h = heights[y * width + x] as number;
        const targetH = delta === TERRAFORM_RAMP_DELTA ? h : clampHeight(h + delta);
        const yTop = targetH * LEVEL_HEIGHT + (delta === TERRAFORM_RAMP_DELTA ? 0.22 : 0.16);
        mesh.position.set((x + 0.5) * CELL_SIZE, yTop, (y + 0.5) * CELL_SIZE);
      }
    }

    if (this.tooltip) {
      this.tooltip.textContent = preview.tooltip;
      this.tooltip.style.display = "block";
      this.tooltip.style.left = `${Math.round(cursorX + 16)}px`;
      this.tooltip.style.top = `${Math.round(cursorY - 12)}px`;
      this.tooltip.style.background = preview.ok ? "rgb(14 48 32 / 88%)" : "rgb(66 16 18 / 92%)";
      this.tooltip.style.color = preview.ok ? "#a8f7ce" : "#ffd0d0";
      this.tooltip.style.border = preview.ok ? "1px solid #2ee88a" : "1px solid #ff4d4d";
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    const first = this.cells[0];
    if (first) first.geometry.dispose();
    this.mat.dispose();
    this.tooltip?.remove();
  }
}
