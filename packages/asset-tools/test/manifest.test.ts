import { describe, expect, it } from "vitest";
import type { Budgets } from "../src/budgets.ts";
import { contentHash, HASH_LENGTH, hashedName, manifestFromFiles } from "../src/manifest.ts";

const budgets: Budgets = {
  version: 1,
  exclude: [],
  categories: [],
  packs: [
    { id: "shell", maxMB: 0.2, include: ["shell/**"] },
    { id: "menu", maxMB: 1.5, include: ["menu/**"] },
    { id: "first-match", maxMB: 7, include: ["**/units/vanguard_*", "**/atlas/**"] },
    { id: "background", maxMB: null, include: ["**"] },
  ],
  totals: { firstMatchPacks: ["shell", "menu", "first-match"], engineReserveMB: 0, firstMatchMB: 10, totalMB: 40 },
};

const bytes = (s: string) => new TextEncoder().encode(s);

const files = [
  { path: "placeholders/units/verdant_scout_t1_lod0.glb", bytes: bytes("verdant scout") },
  { path: "placeholders/units/vanguard_scout_t1_lod0.glb", bytes: bytes("vanguard scout") },
  { path: "placeholders/atlas/vanguard_atlas.png", bytes: bytes("atlas") },
  { path: "menu/bg.glb", bytes: bytes("menu") },
];

describe("content hashing", () => {
  it("uses a truncated SHA-256 of the bytes", () => {
    // sha256("abc") = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
    expect(contentHash(bytes("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223".slice(0, HASH_LENGTH));
    expect(contentHash(bytes("abc"))).toHaveLength(HASH_LENGTH);
  });

  it("inserts the hash before the extension", () => {
    expect(hashedName("units/tank_lod0.glb", "abcd")).toBe("units/tank_lod0.abcd.glb");
    expect(hashedName("a.b/file", "abcd")).toBe("a.b/file.abcd");
  });
});

describe("manifest", () => {
  const m = manifestFromFiles(files, budgets);

  it("assigns load packs by first matching glob, in load order", () => {
    expect(m.assets["placeholders/units/vanguard_scout_t1_lod0.glb"]?.pack).toBe("first-match");
    expect(m.assets["placeholders/atlas/vanguard_atlas.png"]?.pack).toBe("first-match");
    expect(m.assets["placeholders/units/verdant_scout_t1_lod0.glb"]?.pack).toBe("background");
    expect(m.assets["menu/bg.glb"]?.pack).toBe("menu");
    expect(Object.entries(m.packs).map(([id, p]) => [id, p.order])).toEqual([
      ["shell", 0],
      ["menu", 1],
      ["first-match", 2],
      ["background", 3],
    ]);
    expect(m.packs.shell?.files).toEqual([]);
  });

  it("names every file by its content hash", () => {
    for (const f of files) {
      const e = m.assets[f.path];
      expect(e?.hash).toBe(contentHash(f.bytes));
      expect(e?.file).toBe(hashedName(f.path, contentHash(f.bytes)));
      expect(e?.bytes).toBe(f.bytes.length);
    }
  });

  it("is deterministic and independent of input order", () => {
    const again = manifestFromFiles([...files].reverse(), budgets);
    expect(JSON.stringify(again)).toBe(JSON.stringify(m));
    expect(Object.keys(m.assets)).toEqual([...Object.keys(m.assets)].sort());
  });

  it("changes buildHash and only the affected pack hash when one asset changes", () => {
    const changed = files.map((f) => (f.path.includes("verdant") ? { ...f, bytes: bytes("verdant scout v2") } : f));
    const m2 = manifestFromFiles(changed, budgets);
    expect(m2.buildHash).not.toBe(m.buildHash);
    expect(m2.packs.background?.hash).not.toBe(m.packs.background?.hash);
    expect(m2.packs["first-match"]?.hash).toBe(m.packs["first-match"]?.hash);
    expect(m2.packs.menu?.hash).toBe(m.packs.menu?.hash);
  });
});
