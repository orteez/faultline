import { describe, expect, it } from "vitest";
import { ControlGroups, DOUBLE_TAP_MS, DoubleTap } from "../src/input/control-groups.ts";
import { Action, GroupVerb, groupVerb, isAttackMoveModifier, keyAction } from "../src/input/keybinds.ts";

describe("ControlGroups", () => {
  it("assign replaces, add merges, both sorted and unique", () => {
    const g = new ControlGroups();
    g.assign(1, [5, 3, 3]);
    expect(g.get(1)).toEqual([3, 5]);
    g.add(1, [4, 5]);
    expect(g.get(1)).toEqual([3, 4, 5]);
    g.assign(1, [9]);
    expect(g.get(1)).toEqual([9]);
  });
  it("ignores invalid group numbers", () => {
    const g = new ControlGroups();
    g.assign(0, [1]);
    g.assign(10, [1]);
    expect(g.get(0)).toEqual([]);
    expect(g.recall(10, () => true)).toEqual([]);
  });
  it("recall filters and prunes dead members; group persists", () => {
    const g = new ControlGroups();
    g.assign(2, [1, 2, 3]);
    const alive = new Set([1, 3]);
    expect(g.recall(2, (id) => alive.has(id))).toEqual([1, 3]);
    alive.add(2); // id 2 reused by a new unit: must not rejoin
    expect(g.recall(2, (id) => alive.has(id))).toEqual([1, 3]);
    const r = g.recall(2, () => true);
    r.push(99);
    expect(g.get(2)).toEqual([1, 3]);
  });
});

describe("DoubleTap", () => {
  it("detects two taps of the same key within the window", () => {
    const d = new DoubleTap();
    expect(d.tap("Digit1", 0)).toBe(false);
    expect(d.tap("Digit1", DOUBLE_TAP_MS - 1)).toBe(true);
    // a third tap starts over
    expect(d.tap("Digit1", DOUBLE_TAP_MS)).toBe(false);
  });
  it("rejects slow taps and different keys", () => {
    const d = new DoubleTap();
    d.tap("Digit1", 0);
    expect(d.tap("Digit1", DOUBLE_TAP_MS + 1)).toBe(false);
    expect(d.tap("Digit2", DOUBLE_TAP_MS + 50)).toBe(false);
  });
  it("double-click needs the cursor to stay put", () => {
    const d = new DoubleTap(300, 6);
    d.tap("click", 0, 100, 100);
    expect(d.tap("click", 100, 120, 100)).toBe(false);
    expect(d.tap("click", 200, 122, 101)).toBe(true);
  });
});

describe("keybinds", () => {
  it("digits and numpad map to control groups", () => {
    expect(keyAction("Digit7")).toEqual({ action: Action.Group, group: 7 });
    expect(keyAction("Numpad3")).toEqual({ action: Action.Group, group: 3 });
    expect(keyAction("Digit0").action).toBe(Action.None);
  });
  it("does not bind camera keys", () => {
    for (const k of ["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE"]) expect(keyAction(k).action).toBe(Action.None);
    expect(keyAction("KeyH").action).toBe(Action.Stop);
  });
  it("modifier semantics", () => {
    expect(groupVerb({ ctrlKey: true, metaKey: false, shiftKey: false })).toBe(GroupVerb.Assign);
    expect(groupVerb({ ctrlKey: false, metaKey: true, shiftKey: true })).toBe(GroupVerb.Assign);
    expect(groupVerb({ ctrlKey: false, metaKey: false, shiftKey: true })).toBe(GroupVerb.Add);
    expect(groupVerb({ ctrlKey: false, metaKey: false, shiftKey: false })).toBe(GroupVerb.Recall);
    expect(isAttackMoveModifier({ ctrlKey: true, metaKey: false })).toBe(true);
    expect(isAttackMoveModifier({ ctrlKey: false, metaKey: false })).toBe(false);
  });
});
