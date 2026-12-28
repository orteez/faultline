/**
 * Compact interactive selection & control-group bar positioned at bottom-center.
 *
 * Pure data helpers (`summarizeSelection`, `filterSelectionByGroup`, `summarizeControlGroups`,
 * `selectionHpColor`, `controlGroupTooltip`) are 100% DOM- and Three.js-free for direct unit testing.
 * The `SelectionBar` DOM component reuses button nodes across frames so clicks and double-clicks
 * remain responsive even while unit HP changes mid-fight.
 */
import { FACTIONS, UI } from "@faultline/art-tokens";
import { BUILDINGS, UNITS } from "@faultline/content";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapEntityFlag, SnapField } from "@faultline/sim";
import { type ControlGroups, DoubleTap, GROUP_COUNT } from "../input/control-groups.ts";
import { unitTraitTags } from "./match-hud.ts";

/** Accepts a `Set`, an array of entity IDs, or `InputController.selection`. */
export type SelectedIdSource = ReadonlySet<number> | readonly number[] | { has(id: number): boolean };

/** Read-only view of `ControlGroups` so `summarizeControlGroups` cannot mutate stored groups. */
export interface ControlGroupsReader {
  get(n: number): readonly number[];
}

export interface SelectionGroupSummary {
  readonly type: number;
  readonly def: number;
  readonly name: string;
  readonly hint: string;
  readonly tier: number;
  readonly count: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly hpRatio: number;
  readonly entrenched: number;
  readonly corroded: number;
  readonly slowed: number;
  readonly terraforming: number;
  readonly building: number;
  readonly traits: readonly string[];
}

export interface ControlGroupSummary {
  readonly group: number;
  readonly count: number;
  readonly primaryType: number;
  readonly primaryDef: number;
  readonly primaryName: string;
  readonly hint: string;
  readonly overlapsSelection: boolean;
  readonly exactSelection: boolean;
}

export interface SelectionBarOptions {
  localPlayer: number;
  onRecallGroup: (group: number, focus: boolean) => void;
  onFilterGroup: (targetType: number, targetDef: number, remove: boolean) => void;
  container?: HTMLElement;
}

const HP_THROTTLE_MS = 80;

interface EntityDescriptor {
  readonly name: string;
  readonly hint: string;
  readonly tier: number;
  readonly traits: readonly string[];
}

function toIdMatcher(selectedIds: SelectedIdSource): (id: number) => boolean {
  if ("has" in selectedIds && typeof selectedIds.has === "function") {
    return (id) => selectedIds.has(id);
  }
  const list = selectedIds as readonly number[];
  if (list.length === 0) return () => false;
  const set = new Set<number>(list);
  return (id) => set.has(id);
}

function clampRatio(hp: number, maxHp: number): number {
  if (maxHp <= 0) return 0;
  return Math.min(1, Math.max(0, hp / maxHp));
}

function shortHintForName(name: string): string {
  const words = name.trim().split(/\s+/);
  const first = words[0] ?? name;
  if (first.toLowerCase() === "turret" && words[1]) {
    const sub = words[1].replace(/[()]/g, "");
    return sub.toLowerCase() === "anti-air" ? "AA" : sub.toLowerCase() === "anti-ground" ? "Turret" : "Anchor";
  }
  if (first.toLowerCase() === "base") return "Hub";
  return first.length > 9 ? first.slice(0, 8) : first;
}

function describeEntity(type: number, def: number): EntityDescriptor {
  if (type === EntityType.Hub) {
    const bld = BUILDINGS[def];
    const isHub = bld?.id === "hub";
    const name = (isHub ? bld.name : null) ?? "Base hub";
    return {
      name,
      hint: "Hub",
      tier: 0,
      traits: [isHub ? bld.role : "Base hub"],
    };
  }
  if (type === EntityType.Building) {
    const bld = BUILDINGS[def];
    const name = bld?.name ?? "Structure";
    return {
      name,
      hint: shortHintForName(name),
      tier: 0,
      traits: bld?.role ? [bld.role] : [],
    };
  }
  const unit = UNITS[def];
  const name = unit?.name ?? (type === EntityType.Dozer ? "Dozer" : "Unit");
  const baseTags = unit ? unitTraitTags(unit) : [];
  const isTerraformer = Boolean(unit?.canTerraform) || type === EntityType.Dozer;
  const traits = isTerraformer && !baseTags.includes("Terraformer") ? ["Terraformer", ...baseTags] : baseTags;
  return {
    name,
    hint: shortHintForName(name),
    tier: unit?.tier ?? 1,
    traits,
  };
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Health fill colour from `@faultline/art-tokens` (`UI` ramp, or Verdant acid-lime when Corroded). */
export function selectionHpColor(hpRatio: number, corrodedCount = 0): string {
  if (corrodedCount > 0) return FACTIONS.verdant.energy;
  if (hpRatio > 0.6) return UI.healthHigh;
  if (hpRatio > 0.3) return UI.healthMid;
  return UI.healthLow;
}

/** Tooltip text for a control-group chip (`1`–`9`). */
export function controlGroupTooltip(group: number, primaryName?: string, count?: number): string {
  const controls = `${group}: select · double-click: focus · Ctrl+${group}: assign`;
  if (primaryName && count !== undefined && count > 0) {
    return `Group ${group} (${count}× ${primaryName}) — ${controls}`;
  }
  return controls;
}

/**
 * Groups selected entities in `snapshot` by `(type, def)`, aggregating counts, HP, and active
 * `SnapEntityFlag` counts, sorted descending by `tier`, then descending by `count`, then by `name`.
 */
export function summarizeSelection(snapshot: Int32Array, selectedIds: SelectedIdSource): SelectionGroupSummary[] {
  const isSelected = toIdMatcher(selectedIds);
  const total = snapshot[1] ?? 0;
  const buckets = new Map<
    string,
    {
      type: number;
      def: number;
      meta: EntityDescriptor;
      count: number;
      hp: number;
      maxHp: number;
      entrenched: number;
      corroded: number;
      slowed: number;
      terraforming: number;
      building: number;
    }
  >();

  for (let i = 0; i < total; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const id = snapshot[o + SnapField.Id] ?? -1;
    if (!isSelected(id)) continue;
    const type = snapshot[o + SnapField.Type] ?? 0;
    const def = snapshot[o + SnapField.Def] ?? 0;
    const hp = Math.max(0, snapshot[o + SnapField.Hp] ?? 0);
    const maxHp = Math.max(0, snapshot[o + SnapField.MaxHp] ?? 0);
    const flags = snapshot[o + SnapField.Flags] ?? 0;
    const key = `${type}:${def}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        type,
        def,
        meta: describeEntity(type, def),
        count: 0,
        hp: 0,
        maxHp: 0,
        entrenched: 0,
        corroded: 0,
        slowed: 0,
        terraforming: 0,
        building: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.count++;
    bucket.hp += hp;
    bucket.maxHp += maxHp;
    if ((flags & SnapEntityFlag.Entrenched) !== 0) bucket.entrenched++;
    if ((flags & SnapEntityFlag.Corroded) !== 0) bucket.corroded++;
    if ((flags & SnapEntityFlag.Slowed) !== 0) bucket.slowed++;
    if ((flags & SnapEntityFlag.Terraforming) !== 0) bucket.terraforming++;
    if ((flags & SnapEntityFlag.Building) !== 0) bucket.building++;
  }

  const out: SelectionGroupSummary[] = [];
  for (const b of buckets.values()) {
    out.push({
      type: b.type,
      def: b.def,
      name: b.meta.name,
      hint: b.meta.hint,
      tier: b.meta.tier,
      count: b.count,
      hp: b.hp,
      maxHp: b.maxHp,
      hpRatio: clampRatio(b.hp, b.maxHp),
      entrenched: b.entrenched,
      corroded: b.corroded,
      slowed: b.slowed,
      terraforming: b.terraforming,
      building: b.building,
      traits: b.meta.traits,
    });
  }

  out.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.count !== a.count) return b.count - a.count;
    const byName = compareNames(a.name, b.name);
    if (byName !== 0) return byName;
    return a.type - b.type || a.def - b.def;
  });
  return out;
}

/**
 * Filters `selectedIds` by `(targetType, targetDef)`:
 * - `remove = false` (Click): isolates only entities of `(targetType, targetDef)`.
 * - `remove = true` (Shift+Click): removes entities of `(targetType, targetDef)` from selection.
 * Returns ascending unique entity IDs.
 */
export function filterSelectionByGroup(
  snapshot: Int32Array,
  selectedIds: SelectedIdSource,
  targetType: number,
  targetDef: number,
  remove = false,
): number[] {
  const isSelected = toIdMatcher(selectedIds);
  const total = snapshot[1] ?? 0;
  const out: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < total; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const id = snapshot[o + SnapField.Id] ?? -1;
    if (id < 0 || seen.has(id) || !isSelected(id)) continue;
    const type = snapshot[o + SnapField.Type] ?? 0;
    const def = snapshot[o + SnapField.Def] ?? 0;
    const matches = type === targetType && def === targetDef;
    if (remove ? !matches : matches) {
      seen.add(id);
      out.push(id);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

/**
 * Summarizes live owned entities across control groups `1..9` without mutating `groups`
 * or leaking dead / non-owned entity IDs.
 */
export function summarizeControlGroups(
  groups: ControlGroupsReader,
  snapshot: Int32Array,
  localPlayer: number,
  selectedIds?: SelectedIdSource,
): ControlGroupSummary[] {
  const isSelected = selectedIds ? toIdMatcher(selectedIds) : () => false;
  const total = snapshot[1] ?? 0;
  const liveOwned = new Map<number, { type: number; def: number }>();
  let selectedLiveTotal = 0;

  for (let i = 0; i < total; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (snapshot[o + SnapField.Owner] !== localPlayer) continue;
    const id = snapshot[o + SnapField.Id] ?? -1;
    if (id < 0) continue;
    const type = snapshot[o + SnapField.Type] ?? 0;
    const def = snapshot[o + SnapField.Def] ?? 0;
    liveOwned.set(id, { type, def });
    if (isSelected(id)) selectedLiveTotal++;
  }

  const out: ControlGroupSummary[] = [];
  for (let group = 1; group < GROUP_COUNT; group++) {
    const stored = groups.get(group);
    if (stored.length === 0) continue;

    let liveCount = 0;
    let selectedInGroup = 0;
    const typeCounts = new Map<string, { type: number; def: number; count: number; meta: EntityDescriptor }>();

    for (const id of stored) {
      const ent = liveOwned.get(id);
      if (!ent) continue;
      liveCount++;
      if (isSelected(id)) selectedInGroup++;
      const key = `${ent.type}:${ent.def}`;
      const existing = typeCounts.get(key);
      if (existing) {
        existing.count++;
      } else {
        typeCounts.set(key, {
          type: ent.type,
          def: ent.def,
          count: 1,
          meta: describeEntity(ent.type, ent.def),
        });
      }
    }

    if (liveCount === 0) continue;

    let best: { type: number; def: number; count: number; meta: EntityDescriptor } | null = null;
    for (const candidate of typeCounts.values()) {
      if (
        !best ||
        candidate.count > best.count ||
        (candidate.count === best.count && candidate.meta.tier > best.meta.tier) ||
        (candidate.count === best.count &&
          candidate.meta.tier === best.meta.tier &&
          compareNames(candidate.meta.name, best.meta.name) < 0)
      ) {
        best = candidate;
      }
    }

    if (!best) continue;
    out.push({
      group,
      count: liveCount,
      primaryType: best.type,
      primaryDef: best.def,
      primaryName: best.meta.name,
      hint: best.meta.hint,
      overlapsSelection: selectedInGroup > 0,
      exactSelection: selectedInGroup === liveCount && selectedLiveTotal === liveCount,
    });
  }

  return out;
}

function activeStatusBadges(g: SelectionGroupSummary): string[] {
  const badges: string[] = [];
  if (g.building > 0) badges.push("Building");
  if (g.terraforming > 0) badges.push("Terraforming");
  if (g.entrenched > 0) badges.push("Dug-In");
  if (g.corroded > 0) badges.push("Corroded");
  if (g.slowed > 0) badges.push("Slowed");
  return badges;
}

// ------------------------------------------------------------------ DOM widget

interface GroupChipDom {
  button: HTMLButtonElement;
  keyBadge: HTMLSpanElement;
  countSpan: HTMLSpanElement;
  hintSpan: HTMLSpanElement;
}

interface UnitChipDom {
  key: string;
  type: number;
  def: number;
  button: HTMLButtonElement;
  labelSpan: HTMLSpanElement;
  hpFill: HTMLDivElement;
}

interface SingleCardDom {
  root: HTMLDivElement;
  nameSpan: HTMLSpanElement;
  tierSpan: HTMLSpanElement;
  hpTextSpan: HTMLSpanElement;
  hpFill: HTMLDivElement;
  traitsSpan: HTMLSpanElement;
}

export class SelectionBar {
  private readonly opts: SelectionBarOptions;
  private readonly root: HTMLDivElement | null = null;
  private readonly statusSlot: HTMLDivElement | null = null;
  private readonly groupsRow: HTMLDivElement | null = null;
  private readonly selectionRow: HTMLDivElement | null = null;
  private readonly groupTap = new DoubleTap();
  private readonly groupChips = new Map<number, GroupChipDom>();
  private readonly unitChips = new Map<string, UnitChipDom>();
  private singleCard: SingleCardDom | null = null;

  private lastStructureKey = "";
  private lastVisualKey = "";
  private lastRenderMs = Number.NEGATIVE_INFINITY;
  private renderedMode: "empty" | "single" | "multi" = "empty";

  constructor(opts: SelectionBarOptions) {
    this.opts = opts;
    if (typeof document === "undefined") return;

    const root = document.createElement("div");
    root.id = "hud-selection-bar";
    Object.assign(root.style, {
      position: "fixed",
      bottom: "10px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "20",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      gap: "5px",
      maxWidth: "min(560px, calc(100vw - 410px))",
      pointerEvents: "none",
      fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
      color: UI.text,
      userSelect: "none",
    });

    const statusSlot = document.createElement("div");
    statusSlot.id = "hud-selection-statuses";
    Object.assign(statusSlot.style, {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      gap: "4px",
      pointerEvents: "none",
    });

    const groupsRow = document.createElement("div");
    groupsRow.id = "hud-control-groups";
    Object.assign(groupsRow.style, {
      display: "none",
      flexWrap: "wrap",
      justifyContent: "center",
      alignItems: "center",
      gap: "4px",
      pointerEvents: "auto",
    });

    const selectionRow = document.createElement("div");
    selectionRow.id = "hud-selection-panel";
    Object.assign(selectionRow.style, {
      display: "none",
      flexWrap: "wrap",
      justifyContent: "center",
      alignItems: "center",
      gap: "4px",
      padding: "5px 7px",
      borderRadius: "9px",
      background: `${UI.bg}e8`,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 6px 20px rgb(0 0 0 / 48%)",
      pointerEvents: "auto",
    });

    root.append(statusSlot, groupsRow, selectionRow);
    (opts.container ?? document.body).appendChild(root);

    this.root = root;
    this.statusSlot = statusSlot;
    this.groupsRow = groupsRow;
    this.selectionRow = selectionRow;
  }

  /**
   * Docks an existing status banner (such as `CoverHint`, the high-ground readout, or the
   * armed Attack-Move prompt) into the vertical stack directly above the control-group and
   * selection rows so bottom-center indicators never overlap.
   */
  dockAbove(el: HTMLElement | null): void {
    if (!el || !this.statusSlot) return;
    Object.assign(el.style, {
      position: "static",
      left: "",
      bottom: "",
      transform: "",
    });
    this.statusSlot.appendChild(el);
  }

  update(
    snapshot: Int32Array,
    selectedIds: SelectedIdSource,
    groups: ControlGroups | ControlGroupsReader,
    nowMs = performance.now(),
  ): void {
    if (!this.root || !this.groupsRow || !this.selectionRow) return;

    const groupSummaries = summarizeControlGroups(groups, snapshot, this.opts.localPlayer, selectedIds);
    const selSummaries = summarizeSelection(snapshot, selectedIds);

    let totalSelected = 0;
    for (const g of selSummaries) totalSelected += g.count;

    const structureKey =
      groupSummaries.map((g) => `${g.group}:${g.count}:${g.primaryType}:${g.primaryDef}`).join(",") +
      "|" +
      selSummaries.map((s) => `${s.type}:${s.def}:${s.count}`).join(",");

    const isSingle = totalSelected === 1 && selSummaries.length === 1;
    const visualKey =
      structureKey +
      "|" +
      groupSummaries.map((g) => (g.exactSelection ? "2" : g.overlapsSelection ? "1" : "0")).join("") +
      "|" +
      selSummaries
        .map((s) => {
          const hpKey = isSingle ? `${s.hp}/${s.maxHp}` : String(Math.round(s.hpRatio * 50));
          return `${hpKey}:${s.entrenched}:${s.corroded}:${s.slowed}:${s.terraforming}:${s.building}`;
        })
        .join(",");

    const structureChanged = structureKey !== this.lastStructureKey;
    if (!structureChanged) {
      if (visualKey === this.lastVisualKey) return;
      if (nowMs - this.lastRenderMs < HP_THROTTLE_MS) return;
    }

    this.lastStructureKey = structureKey;
    this.lastVisualKey = visualKey;
    this.lastRenderMs = nowMs;

    this.renderControlGroups(groupSummaries);
    this.renderSelection(selSummaries, totalSelected);
  }

  dispose(): void {
    this.root?.remove();
    this.groupChips.clear();
    this.unitChips.clear();
    this.singleCard = null;
  }

  private renderControlGroups(summaries: readonly ControlGroupSummary[]): void {
    if (!this.groupsRow) return;
    if (summaries.length === 0) {
      this.groupsRow.style.display = "none";
      if (this.groupChips.size > 0) {
        this.groupsRow.replaceChildren();
        this.groupChips.clear();
      }
      return;
    }

    this.groupsRow.style.display = "flex";
    const activeGroups = new Set<number>();
    for (const s of summaries) {
      activeGroups.add(s.group);
      let chip = this.groupChips.get(s.group);
      if (!chip) {
        chip = this.createGroupChip(s.group);
        this.groupChips.set(s.group, chip);
      }
      chip.countSpan.textContent = String(s.count);
      chip.hintSpan.textContent = s.hint;
      chip.button.title = controlGroupTooltip(s.group, s.primaryName, s.count);
      chip.button.dataset.active = s.overlapsSelection ? "1" : "0";
      const border = s.exactSelection ? UI.accent : s.overlapsSelection ? `${UI.accent}99` : UI.panelBorder;
      const bg = s.exactSelection ? "rgb(255 176 32 / 22%)" : s.overlapsSelection ? `${UI.panel}f2` : `${UI.bg}e0`;
      chip.button.style.borderColor = border;
      chip.button.style.background = bg;
      chip.keyBadge.style.color = s.overlapsSelection ? UI.accent : UI.textDim;
    }

    for (const [g, chip] of this.groupChips) {
      if (!activeGroups.has(g)) {
        chip.button.remove();
        this.groupChips.delete(g);
      }
    }

    // Keep DOM children ordered 1..9 matching summaries.
    for (let i = 0; i < summaries.length; i++) {
      const s = summaries[i];
      if (!s) continue;
      const chip = this.groupChips.get(s.group);
      if (chip && this.groupsRow.children[i] !== chip.button) {
        this.groupsRow.insertBefore(chip.button, this.groupsRow.children[i] ?? null);
      }
    }
  }

  private createGroupChip(group: number): GroupChipDom {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.controlGroup = String(group);
    Object.assign(button.style, {
      appearance: "none",
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      padding: "3px 7px",
      borderRadius: "999px",
      border: `1px solid ${UI.panelBorder}`,
      background: `${UI.bg}e0`,
      color: UI.text,
      font: "600 11px/1.2 system-ui, -apple-system, 'Segoe UI', sans-serif",
      cursor: "pointer",
      boxShadow: "0 3px 10px rgb(0 0 0 / 40%)",
    });

    const keyBadge = document.createElement("span");
    keyBadge.textContent = `[${group}]`;
    Object.assign(keyBadge.style, {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontWeight: "700",
      fontSize: "10.5px",
      color: UI.textDim,
    });

    const countSpan = document.createElement("span");
    Object.assign(countSpan.style, {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontWeight: "800",
      fontSize: "11px",
      color: UI.text,
    });

    const hintSpan = document.createElement("span");
    Object.assign(hintSpan.style, {
      fontSize: "10px",
      color: UI.textDim,
      maxWidth: "58px",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    });

    button.append(keyBadge, countSpan, hintSpan);
    button.addEventListener("click", () => {
      const focus = this.groupTap.tap(group, performance.now());
      this.opts.onRecallGroup(group, focus);
    });
    return { button, keyBadge, countSpan, hintSpan };
  }

  private renderSelection(summaries: readonly SelectionGroupSummary[], totalSelected: number): void {
    if (!this.selectionRow) return;
    if (summaries.length === 0 || totalSelected === 0) {
      this.selectionRow.style.display = "none";
      if (this.renderedMode !== "empty") {
        this.selectionRow.replaceChildren();
        this.unitChips.clear();
        this.singleCard = null;
        this.renderedMode = "empty";
      }
      return;
    }

    this.selectionRow.style.display = "flex";

    if (totalSelected === 1 && summaries.length === 1) {
      const item = summaries[0];
      if (!item) return;
      if (this.renderedMode !== "single" || !this.singleCard) {
        this.selectionRow.replaceChildren();
        this.unitChips.clear();
        this.singleCard = this.createSingleCard();
        this.selectionRow.appendChild(this.singleCard.root);
        this.renderedMode = "single";
      }
      const card = this.singleCard;
      card.nameSpan.textContent = item.name;
      card.tierSpan.textContent = item.tier > 0 ? `T${item.tier}` : "";
      card.tierSpan.style.display = item.tier > 0 ? "inline-block" : "none";
      card.hpTextSpan.textContent = `${item.hp} / ${item.maxHp} HP`;
      card.hpFill.style.width = `${Math.round(item.hpRatio * 100)}%`;
      card.hpFill.style.background = selectionHpColor(item.hpRatio, item.corroded);

      const tags = [...item.traits, ...activeStatusBadges(item)];
      card.traitsSpan.textContent = tags.join(" · ");
      card.traitsSpan.style.display = tags.length > 0 ? "block" : "none";
      card.traitsSpan.style.color = item.corroded > 0 ? FACTIONS.verdant.energy : UI.textDim;
      return;
    }

    if (this.renderedMode !== "multi") {
      this.selectionRow.replaceChildren();
      this.unitChips.clear();
      this.singleCard = null;
      this.renderedMode = "multi";
    }

    const activeKeys = new Set<string>();
    for (const s of summaries) {
      const key = `${s.type}:${s.def}`;
      activeKeys.add(key);
      let chip = this.unitChips.get(key);
      if (!chip) {
        chip = this.createUnitChip(key, s.type, s.def);
        this.unitChips.set(key, chip);
      }
      chip.labelSpan.textContent = `${s.count}× ${s.name}`;
      chip.hpFill.style.width = `${Math.round(s.hpRatio * 100)}%`;
      chip.hpFill.style.background = selectionHpColor(s.hpRatio, s.corroded);
      const statuses = activeStatusBadges(s);
      const statusSuffix = statuses.length > 0 ? ` (${statuses.join(", ")})` : "";
      chip.button.title = `${s.count}× ${s.name} · ${s.hp} / ${s.maxHp} HP${statusSuffix}\nClick: isolate · Shift+Click: remove`;
      chip.button.style.borderColor = s.corroded > 0 ? `${FACTIONS.verdant.energy}88` : UI.panelBorder;
    }

    for (const [key, chip] of this.unitChips) {
      if (!activeKeys.has(key)) {
        chip.button.remove();
        this.unitChips.delete(key);
      }
    }

    for (let i = 0; i < summaries.length; i++) {
      const s = summaries[i];
      if (!s) continue;
      const chip = this.unitChips.get(`${s.type}:${s.def}`);
      if (chip && this.selectionRow.children[i] !== chip.button) {
        this.selectionRow.insertBefore(chip.button, this.selectionRow.children[i] ?? null);
      }
    }
  }

  private createSingleCard(): SingleCardDom {
    const root = document.createElement("div");
    root.dataset.selectionMode = "single";
    Object.assign(root.style, {
      display: "flex",
      flexDirection: "column",
      gap: "3px",
      minWidth: "184px",
      maxWidth: "320px",
      padding: "1px 4px",
    });

    const topRow = document.createElement("div");
    Object.assign(topRow.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "10px",
    });

    const leftGroup = document.createElement("div");
    Object.assign(leftGroup.style, {
      display: "flex",
      alignItems: "center",
      gap: "5px",
      minWidth: "0",
    });

    const nameSpan = document.createElement("span");
    Object.assign(nameSpan.style, {
      fontSize: "12px",
      fontWeight: "700",
      color: UI.text,
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });

    const tierSpan = document.createElement("span");
    Object.assign(tierSpan.style, {
      padding: "1px 5px",
      borderRadius: "4px",
      background: `${UI.accent}24`,
      border: `1px solid ${UI.accent}66`,
      color: UI.accent,
      font: "700 9.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace",
    });

    leftGroup.append(nameSpan, tierSpan);

    const hpTextSpan = document.createElement("span");
    Object.assign(hpTextSpan.style, {
      font: "700 10.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace",
      color: UI.text,
      whiteSpace: "nowrap",
    });

    topRow.append(leftGroup, hpTextSpan);

    const hpTrack = document.createElement("div");
    Object.assign(hpTrack.style, {
      width: "100%",
      height: "4px",
      borderRadius: "2px",
      background: UI.panel,
      overflow: "hidden",
    });

    const hpFill = document.createElement("div");
    Object.assign(hpFill.style, {
      width: "100%",
      height: "100%",
      background: UI.healthHigh,
    });
    hpTrack.appendChild(hpFill);

    const traitsSpan = document.createElement("span");
    Object.assign(traitsSpan.style, {
      fontSize: "10px",
      color: UI.textDim,
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });

    root.append(topRow, hpTrack, traitsSpan);
    return { root, nameSpan, tierSpan, hpTextSpan, hpFill, traitsSpan };
  }

  private createUnitChip(key: string, type: number, def: number): UnitChipDom {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.unitChip = key;
    Object.assign(button.style, {
      appearance: "none",
      display: "flex",
      flexDirection: "column",
      alignItems: "stretch",
      gap: "3px",
      padding: "4px 8px 3px",
      borderRadius: "6px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
      font: "700 11px/1.15 system-ui, -apple-system, 'Segoe UI', sans-serif",
      cursor: "pointer",
      whiteSpace: "nowrap",
    });

    const labelSpan = document.createElement("span");
    Object.assign(labelSpan.style, {
      color: UI.text,
    });

    const hpTrack = document.createElement("div");
    Object.assign(hpTrack.style, {
      width: "100%",
      height: "3px",
      borderRadius: "2px",
      background: UI.bg,
      overflow: "hidden",
    });

    const hpFill = document.createElement("div");
    Object.assign(hpFill.style, {
      width: "100%",
      height: "100%",
      background: UI.healthHigh,
    });
    hpTrack.appendChild(hpFill);

    button.append(labelSpan, hpTrack);
    button.addEventListener("click", (e) => {
      this.opts.onFilterGroup(type, def, e.shiftKey);
    });

    return { key, type, def, button, labelSpan, hpFill };
  }
}
