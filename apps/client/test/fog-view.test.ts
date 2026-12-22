import { NO_ENTITY, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { FOG_SHADE, FogView } from "../src/render/fog-view.ts";

const W = 16;

/** Fog for slots 0 and 2 that sees cell (1, 1) and has also explored (2, 1). */
function fog(): FogView {
  const view = new FogView();
  view.resize(W, W);
  const visible = new Uint32Array((W * W) / 32);
  const explored = new Uint32Array((W * W) / 32);
  visible[0] = 1 << (W + 1);
  explored[0] = (1 << (W + 1)) | (1 << (W + 2));
  view.apply({ allies: 0b101, visible, explored });
  return view;
}

/** Records as `[id, owner, cellX, cellY]`. */
function snapshot(entities: [number, number, number, number][]): Int32Array {
  const out = new Int32Array(SNAPSHOT_HEADER + entities.length * SNAPSHOT_STRIDE);
  out[0] = 40;
  out[1] = entities.length;
  entities.forEach(([id, owner, cx, cy], i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    out[o + SnapField.Id] = id;
    out[o + SnapField.Owner] = owner;
    out[o + SnapField.X] = (cx * 2 + 1) * 65536;
    out[o + SnapField.Y] = (cy * 2 + 1) * 65536;
  });
  return out;
}

const ids = (s: Int32Array) =>
  Array.from({ length: s[1] ?? 0 }, (_, i) => s[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id]);

describe("FogView", () => {
  const all = snapshot([
    [1, 0, 9, 9],
    [2, 1, 9, 9],
    [3, 1, 1, 1],
    [4, 2, 2, 1],
    [5, 1, 2, 1],
  ]);

  it("sees everything until the worker sends fog", () => {
    const view = new FogView();
    expect(view.filter(all, new Int32Array(all.length))).toBe(all);
    expect(view.seesPoint(0, 0)).toBe(true);
    expect(view.isAlly(7)).toBe(true);
  });

  it("keeps allies and visible enemies, not explored or unseen ones", () => {
    const shown = fog().filter(all, new Int32Array(all.length));
    expect(ids(shown)).toEqual([1, 3, 4]);
    expect(shown[0]).toBe(40);
  });

  it("shades visible, explored and unexplored cells", () => {
    const shade = new Uint8Array(W * W);
    fog().shade(shade);
    expect([shade[W + 1], shade[W + 2], shade[0]]).toEqual([
      FOG_SHADE.visible,
      FOG_SHADE.explored,
      FOG_SHADE.unexplored,
    ]);
  });

  it("hides enemy telegraphs and pad claims out of sight", () => {
    const view = fog();
    const shown = view.filter(all, new Int32Array(all.length));
    const power = (player: number, x: number) => ({ player, x, y: 3, radiusM: 2 });
    const state = {
      pendingPowers: [power(1, 25), power(1, 5), power(0, 25)],
      pads: [
        { index: 0, x: 0, y: 0, hubId: 2 },
        { index: 1, x: 0, y: 0, hubId: 3 },
      ],
    } as unknown as Parameters<FogView["filterMatchState"]>[0];
    const out = view.filterMatchState(state, shown);
    expect(out?.pendingPowers.map((p) => [p.player, p.x])).toEqual([
      [1, 5],
      [0, 25],
    ]);
    expect(out?.pads.map((p) => p.hubId)).toEqual([NO_ENTITY, 3]);
  });
});
