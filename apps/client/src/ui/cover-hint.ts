/**
 * Tells the player when selected troops stand in forest cover or carry active tactical traits/statuses
 * (Dug-In entrenchment, Corroded armor debuff, Concussive slow). Stacked cleanly above the bottom-center
 * selection & control-group bar (`SelectionBar`) so status indicators never overlap.
 */
import { UI } from "@faultline/art-tokens";
import { RULES, UNITS } from "@faultline/content";
import {
  CORRODED_DAMAGE_BONUS_PCT,
  ENTRENCH_DAMAGE_REDUCTION_PCT,
  ENTRENCH_RANGE_BONUS_Q16,
  EntityType,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
  TerrainType,
} from "@faultline/sim";

export interface SelectionStatuses {
  cover: number;
  entrenched: number;
  corroded: number;
  slowed: number;
}

/** Selected ground units standing in forest: the ones that take less weapon damage (the sim's rule). */
export function unitsInCover(
  snapshot: Int32Array,
  selected: ReadonlySet<number>,
  terrain: Uint8Array,
  width: number,
): number {
  return selectionStatuses(snapshot, selected, terrain, width).cover;
}

/** Counts active terrain and faction-mechanic statuses across the player's current selection. */
export function selectionStatuses(
  snapshot: Int32Array,
  selected: ReadonlySet<number>,
  terrain: Uint8Array,
  width: number,
): SelectionStatuses {
  let cover = 0;
  let entrenched = 0;
  let corroded = 0;
  let slowed = 0;
  for (let i = 0; i < (snapshot[1] ?? 0); i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (!selected.has(snapshot[o + SnapField.Id] as number)) continue;
    const type = snapshot[o + SnapField.Type];
    const flags = (snapshot[o + SnapField.Flags] as number) ?? 0;
    if ((flags & SnapEntityFlag.Entrenched) !== 0) entrenched++;
    if ((flags & SnapEntityFlag.Corroded) !== 0) corroded++;
    if ((flags & SnapEntityFlag.Slowed) !== 0) slowed++;
    if (type !== EntityType.Unit && type !== EntityType.Dozer) continue;
    if (UNITS[snapshot[o + SnapField.Def] as number]?.traits?.includes("flying")) continue;
    // Q16.16 metres to 2 m cells.
    const cell = ((snapshot[o + SnapField.Y] as number) >> 17) * width + ((snapshot[o + SnapField.X] as number) >> 17);
    if (terrain[cell] === TerrainType.Forest) cover++;
  }
  return { cover, entrenched, corroded, slowed };
}

export function coverText(n: number): string {
  if (n === 0) return "";
  return `${n} ${n === 1 ? "unit" : "units"} in forest cover: −${RULES.terrain.forestCoverPct}% weapon damage taken`;
}

export function statusHintText(s: SelectionStatuses): string {
  if (s.entrenched === 0 && s.corroded === 0 && s.slowed === 0) return coverText(s.cover);
  const parts: string[] = [];
  if (s.cover > 0) parts.push(`${s.cover} in forest cover (−${RULES.terrain.forestCoverPct}% dmg)`);
  if (s.entrenched > 0)
    parts.push(
      `${s.entrenched} dug in (−${ENTRENCH_DAMAGE_REDUCTION_PCT}% dmg, +${ENTRENCH_RANGE_BONUS_Q16 / 65536}m range)`,
    );
  if (s.corroded > 0) parts.push(`${s.corroded} corroded (+${CORRODED_DAMAGE_BONUS_PCT}% dmg taken)`);
  if (s.slowed > 0) parts.push(`${s.slowed} slowed`);
  return parts.join(" · ");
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
      bottom: "118px",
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

  get element(): HTMLElement | null {
    return this.el;
  }

  update(count: number): void {
    this.setText(coverText(count));
  }

  updateStatuses(statuses: SelectionStatuses): void {
    this.setText(statusHintText(statuses));
  }

  private setText(text: string): void {
    if (text === this.last || !this.el) return;
    this.last = text;
    this.el.textContent = text;
    this.el.style.display = text ? "block" : "none";
  }
}
