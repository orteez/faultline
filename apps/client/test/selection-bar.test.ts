import { FACTIONS, UI } from "@faultline/art-tokens";
import { BUILDING_INDEX, UNIT_INDEX, UNITS } from "@faultline/content";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_INTS, SNAPSHOT_STRIDE, SnapEntityFlag, SnapField } from "@faultline/sim";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlGroups } from "../src/input/control-groups.ts";
import { Selection } from "../src/input/selection.ts";
import {
  controlGroupTooltip,
  filterSelectionByGroup,
  SelectionBar,
  selectionHpColor,
  summarizeControlGroups,
  summarizeSelection,
} from "../src/ui/selection-bar.ts";

interface TestEntity {
  id: number;
  type: number;
  def: number;
  owner?: number;
  hp: number;
  maxHp: number;
  flags?: number;
}

function buildSnap(entities: TestEntity[]): Int32Array {
  const s = new Int32Array(SNAPSHOT_INTS);
  s[0] = 10;
  s[1] = entities.length;
  entities.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    s[o + SnapField.Id] = e.id;
    s[o + SnapField.Type] = e.type;
    s[o + SnapField.Owner] = e.owner ?? 0;
    s[o + SnapField.X] = 20 * 65536;
    s[o + SnapField.Y] = 20 * 65536;
    s[o + SnapField.Hp] = e.hp;
    s[o + SnapField.MaxHp] = e.maxHp;
    s[o + SnapField.Def] = e.def;
    s[o + SnapField.Flags] = e.flags ?? 0;
  });
  return s;
}

function unitDefIndex(id: string): number {
  const idx = UNIT_INDEX.get(id);
  if (idx === undefined) throw new Error(`Unknown unit ${id}`);
  return idx;
}

function buildingDefIndex(id: string): number {
  const idx = BUILDING_INDEX.get(id);
  if (idx === undefined) throw new Error(`Unknown building ${id}`);
  return idx;
}

describe("summarizeSelection", () => {
  const rifleDef = unitDefIndex("vg_rifle_squad");
  const rocketDef = unitDefIndex("vg_rocket_team");
  const dozerDef = unitDefIndex("vg_dozer");
  const tankDef = unitDefIndex("vg_hammer_tank");
  const titanDef = unitDefIndex("vg_titan");
  const barracksDef = buildingDefIndex("barracks");
  const hubDef = buildingDefIndex("hub");

  it("summarizes a single selected entity with exact HP, tier, traits, and status counts", () => {
    const tankHp = UNITS[tankDef]?.hp ?? 900;
    const snap = buildSnap([
      {
        id: 7,
        type: EntityType.Unit,
        def: tankDef,
        hp: 450,
        maxHp: tankHp,
        flags: SnapEntityFlag.Corroded | SnapEntityFlag.Slowed,
      },
      { id: 8, type: EntityType.Unit, def: rifleDef, hp: 240, maxHp: 240 },
    ]);

    const sel = new Selection();
    sel.set([7]);
    const summary = summarizeSelection(snap, sel);

    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      type: EntityType.Unit,
      def: tankDef,
      name: "Hammer tank",
      tier: 2,
      count: 1,
      hp: 450,
      maxHp: tankHp,
      entrenched: 0,
      corroded: 1,
      slowed: 1,
      terraforming: 0,
    });
    expect(summary[0]?.hpRatio).toBeCloseTo(450 / tankHp, 5);
    expect(summary[0]?.traits).toContain("Concussive");
  });

  it("preserves hubs, buildings, dozers, and units and sorts descending by tier, then count, then name", () => {
    const snap = buildSnap([
      // 3× Rifle squad (T1)
      { id: 1, type: EntityType.Unit, def: rifleDef, hp: 240, maxHp: 240, flags: SnapEntityFlag.Entrenched },
      { id: 2, type: EntityType.Unit, def: rifleDef, hp: 120, maxHp: 240, flags: SnapEntityFlag.Entrenched },
      { id: 3, type: EntityType.Unit, def: rifleDef, hp: 180, maxHp: 240 },
      // 3× Rocket team (T1 — tied count with Rifle squad, alphabetical after "Rifle squad")
      { id: 4, type: EntityType.Unit, def: rocketDef, hp: 200, maxHp: 200 },
      { id: 5, type: EntityType.Unit, def: rocketDef, hp: 100, maxHp: 200 },
      { id: 6, type: EntityType.Unit, def: rocketDef, hp: 200, maxHp: 200 },
      // 1× Dozer (T1 — lower count than 3× infantry)
      { id: 7, type: EntityType.Dozer, def: dozerDef, hp: 300, maxHp: 320, flags: SnapEntityFlag.Terraforming },
      // 2× Hammer tank (T2)
      { id: 8, type: EntityType.Unit, def: tankDef, hp: 900, maxHp: 900 },
      { id: 9, type: EntityType.Unit, def: tankDef, hp: 450, maxHp: 900, flags: SnapEntityFlag.Corroded },
      // 1× Titan mech (T3)
      { id: 10, type: EntityType.Unit, def: titanDef, hp: 5000, maxHp: 6400, flags: SnapEntityFlag.Slowed },
      // Structures (T0)
      { id: 11, type: EntityType.Building, def: barracksDef, hp: 1200, maxHp: 1200 },
      { id: 12, type: EntityType.Hub, def: hubDef, hp: 4000, maxHp: 4000 },
    ]);

    const summary = summarizeSelection(snap, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(summary.map((g) => `${g.count}× ${g.name} (T${g.tier})`)).toEqual([
      "1× Titan mech (T3)",
      "2× Hammer tank (T2)",
      "3× Rifle squad (T1)",
      "3× Rocket team (T1)",
      "1× Dozer (T1)",
      "1× Barracks (T0)",
      "1× Base hub (T0)",
    ]);

    // Check aggregated HP and status flag counts on each bucket.
    const rifles = summary.find((g) => g.name === "Rifle squad");
    expect(rifles).toMatchObject({
      count: 3,
      hp: 540,
      maxHp: 720,
      hpRatio: 0.75,
      entrenched: 2,
      corroded: 0,
      slowed: 0,
    });

    const tanks = summary.find((g) => g.name === "Hammer tank");
    expect(tanks).toMatchObject({
      count: 2,
      hp: 1350,
      maxHp: 1800,
      hpRatio: 0.75,
      corroded: 1,
    });

    const dozers = summary.find((g) => g.name === "Dozer");
    expect(dozers).toMatchObject({
      type: EntityType.Dozer,
      count: 1,
      terraforming: 1,
    });
    expect(dozers?.traits).toEqual(["Terraformer", "Field Repair"]);
  });

  it("handles empty selections and zero maxHp safely", () => {
    const snap = buildSnap([{ id: 1, type: EntityType.Unit, def: rifleDef, hp: 0, maxHp: 0 }]);
    expect(summarizeSelection(snap, new Set())).toEqual([]);
    const zero = summarizeSelection(snap, new Set([1]));
    expect(zero[0]?.hpRatio).toBe(0);
  });
});

describe("filterSelectionByGroup", () => {
  const rifleDef = unitDefIndex("vg_rifle_squad");
  const tankDef = unitDefIndex("vg_hammer_tank");
  const dozerDef = unitDefIndex("vg_dozer");

  const snap = buildSnap([
    { id: 12, type: EntityType.Unit, def: rifleDef, hp: 240, maxHp: 240 },
    { id: 3, type: EntityType.Unit, def: tankDef, hp: 900, maxHp: 900 },
    { id: 5, type: EntityType.Unit, def: rifleDef, hp: 200, maxHp: 240 },
    { id: 9, type: EntityType.Dozer, def: dozerDef, hp: 320, maxHp: 320 },
    { id: 20, type: EntityType.Unit, def: tankDef, hp: 800, maxHp: 900 }, // unselected
  ]);

  it("isolates only the clicked unit type in ascending ID order", () => {
    expect(filterSelectionByGroup(snap, [12, 3, 5, 9], EntityType.Unit, rifleDef, false)).toEqual([5, 12]);
    expect(filterSelectionByGroup(snap, new Set([12, 3, 5, 9]), EntityType.Dozer, dozerDef, false)).toEqual([9]);
  });

  it("removes only the Shift+clicked unit type while keeping remaining selected types", () => {
    expect(filterSelectionByGroup(snap, [12, 3, 5, 9], EntityType.Unit, rifleDef, true)).toEqual([3, 9]);
    // Removing the sole remaining type yields an empty selection.
    expect(filterSelectionByGroup(snap, [5, 12], EntityType.Unit, rifleDef, true)).toEqual([]);
  });

  it("handles empty or non-matching selections cleanly", () => {
    expect(filterSelectionByGroup(snap, [], EntityType.Unit, rifleDef, false)).toEqual([]);
    expect(filterSelectionByGroup(snap, [3, 9], EntityType.Unit, rifleDef, false)).toEqual([]);
    expect(filterSelectionByGroup(snap, [3, 9], EntityType.Unit, rifleDef, true)).toEqual([3, 9]);
  });
});

describe("summarizeControlGroups", () => {
  afterEach(() => vi.unstubAllGlobals());

  const rifleDef = unitDefIndex("vg_rifle_squad");
  const tankDef = unitDefIndex("vg_hammer_tank");
  const dozerDef = unitDefIndex("vg_dozer");

  it("reports live owned counts, primary unit hints, and selection overlap in group order without mutating groups", () => {
    const groups = new ControlGroups();
    groups.assign(4, [10, 11, 99]); // 99 is dead (not in snapshot)
    groups.assign(1, [1, 2, 3, 40, 50]); // 40 is enemy-owned, 50 is dead
    groups.assign(2, [88, 89]); // all dead -> omitted from UI chips
    groups.assign(7, [20]); // 1 live dozer

    const snap = buildSnap([
      { id: 1, type: EntityType.Unit, def: rifleDef, owner: 0, hp: 240, maxHp: 240 },
      { id: 2, type: EntityType.Unit, def: rifleDef, owner: 0, hp: 240, maxHp: 240 },
      { id: 3, type: EntityType.Unit, def: tankDef, owner: 0, hp: 900, maxHp: 900 },
      { id: 40, type: EntityType.Unit, def: rifleDef, owner: 1, hp: 240, maxHp: 240 }, // enemy
      { id: 10, type: EntityType.Unit, def: tankDef, owner: 0, hp: 900, maxHp: 900 },
      { id: 11, type: EntityType.Unit, def: tankDef, owner: 0, hp: 900, maxHp: 900 },
      { id: 20, type: EntityType.Dozer, def: dozerDef, owner: 0, hp: 320, maxHp: 320 },
    ]);

    const chips = summarizeControlGroups(groups, snap, 0, new Set([10, 11]));
    expect(chips).toEqual([
      {
        group: 1,
        count: 3,
        primaryType: EntityType.Unit,
        primaryDef: rifleDef,
        primaryName: "Rifle squad",
        hint: "Rifle",
        overlapsSelection: false,
        exactSelection: false,
      },
      {
        group: 4,
        count: 2,
        primaryType: EntityType.Unit,
        primaryDef: tankDef,
        primaryName: "Hammer tank",
        hint: "Hammer",
        overlapsSelection: true,
        exactSelection: true,
      },
      {
        group: 7,
        count: 1,
        primaryType: EntityType.Dozer,
        primaryDef: dozerDef,
        primaryName: "Dozer",
        hint: "Dozer",
        overlapsSelection: false,
        exactSelection: false,
      },
    ]);

    // Stored IDs must NOT have been mutated by summarizeControlGroups.
    expect(groups.get(1)).toEqual([1, 2, 3, 40, 50]);
    expect(groups.get(2)).toEqual([88, 89]);
    expect(groups.get(4)).toEqual([10, 11, 99]);
  });

  it("formats control-group tooltips and HP fill colors consistently with art-tokens", () => {
    expect(controlGroupTooltip(1, "Rifle squad", 6)).toBe(
      "Group 1 (6× Rifle squad) — 1: select · double-click: focus · Ctrl+1: assign",
    );
    expect(selectionHpColor(0.85, 0)).toBe(UI.healthHigh);
    expect(selectionHpColor(0.45, 0)).toBe(UI.healthMid);
    expect(selectionHpColor(0.2, 0)).toBe(UI.healthLow);
    expect(selectionHpColor(0.95, 1)).toBe(FACTIONS.verdant.energy);
  });

  it("is safe to instantiate and update in a headless (no-DOM) environment", () => {
    const bar = new SelectionBar({
      localPlayer: 0,
      onRecallGroup: () => {},
      onFilterGroup: () => {},
    });
    const groups = new ControlGroups();
    groups.assign(1, [1]);
    const snap = buildSnap([{ id: 1, type: EntityType.Unit, def: rifleDef, hp: 240, maxHp: 240 }]);
    expect(() => bar.update(snap, [1], groups, 100)).not.toThrow();
    expect(() => bar.dispose()).not.toThrow();
  });

  it("renders interactive DOM chips, supports isolate/remove clicks, double-click group focus, docking, and throttles HP-only redraws", () => {
    interface FakeEl {
      tag: string;
      id: string;
      type: string;
      title: string;
      textContent: string;
      dataset: Record<string, string>;
      style: Record<string, string>;
      children: FakeEl[];
      parent: FakeEl | null;
      listeners: Map<string, (e: Record<string, unknown>) => void>;
      append: (...nodes: FakeEl[]) => void;
      appendChild: (node: FakeEl) => FakeEl;
      insertBefore: (node: FakeEl, ref: FakeEl | null) => FakeEl;
      replaceChildren: (...nodes: FakeEl[]) => void;
      remove: () => void;
      addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => void;
      click: (extra?: Record<string, unknown>) => void;
    }

    const createElement = (tag: string): FakeEl => {
      const el: FakeEl = {
        tag,
        id: "",
        type: "",
        title: "",
        textContent: "",
        dataset: {},
        style: {},
        children: [],
        parent: null,
        listeners: new Map(),
        append(...nodes: FakeEl[]) {
          for (const n of nodes) el.appendChild(n);
        },
        appendChild(node: FakeEl) {
          node.remove();
          node.parent = el;
          el.children.push(node);
          return node;
        },
        insertBefore(node: FakeEl, ref: FakeEl | null) {
          node.remove();
          node.parent = el;
          if (!ref) {
            el.children.push(node);
          } else {
            const idx = el.children.indexOf(ref);
            if (idx >= 0) el.children.splice(idx, 0, node);
            else el.children.push(node);
          }
          return node;
        },
        replaceChildren(...nodes: FakeEl[]) {
          for (const c of el.children) c.parent = null;
          el.children = [];
          for (const n of nodes) el.appendChild(n);
        },
        remove() {
          if (!el.parent) return;
          const idx = el.parent.children.indexOf(el);
          if (idx >= 0) el.parent.children.splice(idx, 1);
          el.parent = null;
        },
        addEventListener(ev, fn) {
          el.listeners.set(ev, fn);
        },
        click(extra = {}) {
          el.listeners.get("click")?.({ shiftKey: false, ...extra });
        },
      };
      return el;
    };

    const body = createElement("body");
    vi.stubGlobal("document", { createElement, body });

    const onRecallGroup = vi.fn();
    const onFilterGroup = vi.fn();
    const bar = new SelectionBar({
      localPlayer: 0,
      onRecallGroup,
      onFilterGroup,
    });

    const coverEl = createElement("div");
    coverEl.style.position = "fixed";
    coverEl.style.bottom = "118px";
    bar.dockAbove(coverEl as unknown as HTMLElement);
    expect(coverEl.style.position).toBe("static");
    expect(coverEl.style.bottom).toBe("");

    const groups = new ControlGroups();
    groups.assign(1, [1, 2, 3]);
    const snap = buildSnap([
      { id: 1, type: EntityType.Unit, def: rifleDef, hp: 240, maxHp: 240 },
      { id: 2, type: EntityType.Unit, def: rifleDef, hp: 180, maxHp: 240 },
      { id: 3, type: EntityType.Unit, def: tankDef, hp: 900, maxHp: 900 },
    ]);

    bar.update(snap, [1, 2, 3], groups, 1000);
    const root = body.children[0];
    const groupsRow = root?.children[1];
    const selRow = root?.children[2];
    expect(groupsRow?.style.display).toBe("flex");
    expect(selRow?.style.display).toBe("flex");
    expect(groupsRow?.children).toHaveLength(1);
    expect(selRow?.children).toHaveLength(2); // Hammer tank (T2) + Rifle squad (T1)

    // Single-click vs double-click on control-group chip [1].
    const groupBtn = groupsRow?.children[0];
    groupBtn?.click();
    expect(onRecallGroup).toHaveBeenNthCalledWith(1, 1, false);
    groupBtn?.click();
    expect(onRecallGroup).toHaveBeenNthCalledWith(2, 1, true);

    // Click and Shift+click on unit chips.
    const tankChip = selRow?.children[0];
    const rifleChip = selRow?.children[1];
    expect(tankChip?.children[0]?.textContent).toBe("1× Hammer tank");
    expect(rifleChip?.children[0]?.textContent).toBe("2× Rifle squad");

    rifleChip?.click({ shiftKey: false });
    expect(onFilterGroup).toHaveBeenNthCalledWith(1, EntityType.Unit, rifleDef, false);
    rifleChip?.click({ shiftKey: true });
    expect(onFilterGroup).toHaveBeenNthCalledWith(2, EntityType.Unit, rifleDef, true);

    // HP-only change within throttle window keeps existing DOM width until throttle elapses, and preserves button identity!
    const snapDamaged = buildSnap([
      { id: 1, type: EntityType.Unit, def: rifleDef, hp: 60, maxHp: 240 },
      { id: 2, type: EntityType.Unit, def: rifleDef, hp: 60, maxHp: 240 },
      { id: 3, type: EntityType.Unit, def: tankDef, hp: 900, maxHp: 900 },
    ]);
    const prevWidth = rifleChip?.children[1]?.children[0]?.style.width;
    bar.update(snapDamaged, [1, 2, 3], groups, 1020);
    expect(rifleChip?.children[1]?.children[0]?.style.width).toBe(prevWidth);
    bar.update(snapDamaged, [1, 2, 3], groups, 1100);
    expect(rifleChip?.children[1]?.children[0]?.style.width).toBe("25%");
    expect(selRow?.children[1]).toBe(rifleChip);

    // Single-entity selection renders exact HP and traits.
    bar.update(snapDamaged, [3], groups, 1200);
    expect(selRow?.children[0]?.dataset.selectionMode).toBe("single");

    bar.dispose();
    expect(body.children).toHaveLength(0);
    vi.unstubAllGlobals();
  });
});
