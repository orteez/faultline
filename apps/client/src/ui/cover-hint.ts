/**
 * Tells the player when selected troops stand in forest cover. There is no selection panel, so this one line above the
 * command card is it. The count is worked out from what is on screen.
 */
import { UI } from "@faultline/art-tokens";
import { RULES, UNITS } from "@faultline/content";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField, TerrainType } from "@faultline/sim";

/** Selected ground units standing in forest: the ones that take less weapon damage (the sim's rule). */
export function unitsInCover(
  snapshot: Int32Array,
  selected: ReadonlySet<number>,
  terrain: Uint8Array,
  width: number,
): number {
  let n = 0;
  for (let i = 0; i < (snapshot[1] ?? 0); i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const type = snapshot[o + SnapField.Type];
    if (type !== EntityType.Unit && type !== EntityType.Dozer) continue;
    if (!selected.has(snapshot[o + SnapField.Id] as number)) continue;
    if (UNITS[snapshot[o + SnapField.Def] as number]?.traits?.includes("flying")) continue;
    // Q16.16 metres to 2 m cells.
    const cell = ((snapshot[o + SnapField.Y] as number) >> 17) * width + ((snapshot[o + SnapField.X] as number) >> 17);
    if (terrain[cell] === TerrainType.Forest) n++;
  }
  return n;
}

export function coverText(n: number): string {
  if (n === 0) return "";
  return `${n} ${n === 1 ? "unit" : "units"} in forest cover: −${RULES.terrain.forestCoverPct}% weapon damage taken`;
}

export class CoverHint {
  private readonly el: HTMLElement | null = null;
  private last = "";

  constructor() {
    if (typeof document === "undefined") return;
    const el = document.createElement("div");
    el.id = "cover-hint";
    Object.assign(el.style, {
      position: "fixed",
      bottom: "80px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "19",
      display: "none",
      padding: "4px 10px",
      borderRadius: "8px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
      font: "12px system-ui, sans-serif",
      pointerEvents: "none",
      whiteSpace: "nowrap",
    });
    document.body.appendChild(el);
    this.el = el;
  }

  update(count: number): void {
    const text = coverText(count);
    if (text === this.last || !this.el) return;
    this.last = text;
    this.el.textContent = text;
    this.el.style.display = text ? "block" : "none";
  }
}
