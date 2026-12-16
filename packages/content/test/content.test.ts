import { describe, expect, it } from "vitest";
import {
  BUILDINGS,
  CONTENT,
  CONTENT_VERSION,
  canonicalJson,
  DISASTERS,
  fnv1aUtf8,
  LEADERS,
  POWERS,
  UNITS,
  validate,
} from "../src/index.ts";

describe("content", () => {
  it("validates with zero errors", () => {
    expect(validate(CONTENT)).toEqual([]);
  });

  it("has the GDD roster: 6 leaders × (3 powers + ultimate), 5 disasters, 18 units", () => {
    expect(LEADERS).toHaveLength(6);
    expect(POWERS).toHaveLength(24);
    expect(DISASTERS).toHaveLength(5);
    expect(UNITS).toHaveLength(18);
    expect(BUILDINGS.filter((b) => b.buildable).map((b) => b.id)).toEqual([
      "hub",
      "extractor",
      "reactor",
      "barracks",
      "foundry",
      "airpad",
      "leader_shrine",
      "turret_ground",
      "turret_air",
      "turret_anchor",
    ]);
  });

  it("validate() catches broken content", () => {
    const broken = {
      ...CONTENT,
      powers: CONTENT.powers.map((p, i) =>
        i === 0
          ? {
              ...p,
              cooldownTicks: 10.5,
              effects: [
                {
                  kind: "spawn" as const,
                  shape: { kind: "global" as const },
                  what: "nope",
                  count: 1,
                  lifetimeTicks: 0,
                },
              ],
            }
          : p,
      ),
      leaders: [...CONTENT.leaders, { ...CONTENT.leaders[0] }],
    };
    const errors = validate(broken);
    expect(errors.some((e) => e.includes("non-integer"))).toBe(true);
    expect(errors.some((e) => e.includes("spawns unknown nope"))).toBe(true);
    expect(errors.some((e) => e.includes("duplicate id"))).toBe(true);
  });

  it("CONTENT_VERSION is a stable u32 of canonical JSON", () => {
    expect(Number.isInteger(CONTENT_VERSION)).toBe(true);
    expect(CONTENT_VERSION).toBeGreaterThanOrEqual(0);
    expect(CONTENT_VERSION).toBeLessThan(2 ** 32);
    expect(fnv1aUtf8(canonicalJson(CONTENT))).toBe(CONTENT_VERSION);
    // Key order must not matter.
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    // Any content change changes the version.
    const tweaked = { ...CONTENT, units: CONTENT.units.map((u, i) => (i === 0 ? { ...u, hp: u.hp + 1 } : u)) };
    expect(fnv1aUtf8(canonicalJson(tweaked))).not.toBe(CONTENT_VERSION);
  });

  it("fnv1aUtf8 golden values", () => {
    expect(fnv1aUtf8("")).toBe(0x811c9dc5);
    expect(fnv1aUtf8("a")).toBe(0xe40c292c);
    expect(fnv1aUtf8("foobar")).toBe(0xbf9cf968);
    expect(fnv1aUtf8("é")).toBe(fnv1aUtf8("\u00e9"));
  });
});
