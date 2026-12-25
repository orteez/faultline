import { MAX_PLAYERS, SNAPSHOT_HEADER, SNAPSHOT_INTS, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";

export interface SnapEntity {
  id: number;
  type: number;
  owner?: number;
  /** World metres (converted to Q16.16). */
  x: number;
  z: number;
  hp?: number;
  maxHp?: number;
  def?: number;
  flags?: number;
}

/** Builds a render snapshot (packages/sim snapshot layout) for tests. */
export function makeSnapshot(tick: number, entities: SnapEntity[]): Int32Array {
  const s = new Int32Array(SNAPSHOT_INTS);
  s[0] = tick;
  s[1] = entities.length;
  for (let p = 0; p < MAX_PLAYERS; p++) s[4 + p] = 0;
  entities.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    s[o + SnapField.Id] = e.id;
    s[o + SnapField.Type] = e.type;
    s[o + SnapField.Owner] = e.owner ?? 0;
    s[o + SnapField.X] = Math.round(e.x * 65536);
    s[o + SnapField.Y] = Math.round(e.z * 65536);
    s[o + SnapField.Hp] = e.hp ?? 100;
    s[o + SnapField.MaxHp] = e.maxHp ?? 0;
    s[o + SnapField.Def] = e.def ?? 0;
    s[o + SnapField.Flags] = e.flags ?? 0;
  });
  return s;
}

/** Small deterministic PRNG for jitter in tests (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
