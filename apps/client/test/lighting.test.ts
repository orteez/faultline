import { BIOMES, LIGHT_RIG } from "@faultline/art-tokens";
import { EntityType, SNAPSHOT_INTS } from "@faultline/sim";
import { PerspectiveCamera, Scene, Vector3 } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { cameraPosition, ZOOM_LEVELS } from "../src/camera.ts";
import { FogView } from "../src/render/fog-view.ts";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import { fitShadow, lightBasis, type ShadowFit, type Vec3, type ViewRay } from "../src/render/shadow-fit.ts";
import { AutoShadows, OVER_BUDGET_FOR_MS, SETTLE_MS, startingShadowLevel } from "../src/render/shadow-quality.ts";
import { lightTint, rampValue } from "../src/render/toon-material.ts";
import { UnitsRenderer } from "../src/render/units-renderer.ts";
import { makeSnapshot } from "./helpers.ts";

const basis = lightBasis(LIGHT_RIG.sunAzimuthDeg, LIGHT_RIG.sunElevationDeg);
const ground = { width: 256, depth: 256, minY: -1.25, maxY: 16 };
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function view(targetX: number, targetZ: number, level: number): { camera: PerspectiveCamera; rays: ViewRay[] } {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.5, 2000);
  camera.position.set(...cameraPosition(targetX, targetZ, 0, ZOOM_LEVELS[level] as (typeof ZOOM_LEVELS)[number]));
  camera.lookAt(targetX, 4, targetZ);
  camera.updateMatrixWorld();
  const rays = [-1, 1].flatMap((x) =>
    [-1, 1].map((y) => {
      const d = new Vector3(x, y, 0.5).unproject(camera).sub(camera.position).normalize();
      return {
        origin: camera.position.toArray() as [number, number, number],
        dir: d.toArray() as [number, number, number],
      };
    }),
  );
  return { camera, rays };
}

/** Whether the shadow box holds `p`, within its depth range. */
function covers(f: ShadowFit, p: Vec3): boolean {
  const d: Vec3 = [p[0] - f.target[0], p[1] - f.target[1], p[2] - f.target[2]];
  const depth = dot([f.position[0] - p[0], f.position[1] - p[1], f.position[2] - p[2]], basis.toSun);
  return (
    Math.abs(dot(d, basis.right)) <= f.halfWidth &&
    Math.abs(dot(d, basis.up)) <= f.halfHeight &&
    depth >= f.near &&
    depth <= f.far
  );
}

describe("shadow fit", () => {
  it("has an orthonormal basis with the sun above the horizon", () => {
    for (const v of [basis.toSun, basis.right, basis.up]) expect(Math.hypot(...v)).toBeCloseTo(1);
    expect(dot(basis.toSun, basis.right)).toBeCloseTo(0);
    expect(dot(basis.toSun, basis.up)).toBeCloseTo(0);
    expect(dot(basis.right, basis.up)).toBeCloseTo(0);
    expect(basis.toSun[1]).toBeGreaterThan(0.5);
  });

  it("covers every visible point of the map at every zoom, also at the map's edges", () => {
    for (let level = 0; level < ZOOM_LEVELS.length; level++) {
      for (const [tx, tz] of [
        [128, 128],
        [0, 0],
        [256, 256],
        [10, 200],
      ] as const) {
        const { camera, rays } = view(tx, tz, level);
        const fit = fitShadow(rays, ground, basis, 2048, camera.far);
        let seen = 0;
        for (let x = 0; x <= ground.width; x += 8) {
          for (let z = 0; z <= ground.depth; z += 8) {
            for (const y of [0, 8.75]) {
              const ndc = new Vector3(x, y, z).project(camera);
              if (Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1 || ndc.z > 1) continue;
              seen++;
              expect(covers(fit, [x, y, z]), `level ${level} target ${tx},${tz} point ${x},${y},${z}`).toBe(true);
            }
          }
        }
        expect(seen).toBeGreaterThan(0);
      }
    }
  });

  it("is tighter when zoomed in", () => {
    const near = view(128, 128, 0);
    const far = view(128, 128, 2);
    const a = fitShadow(near.rays, ground, basis, 2048, 2000);
    const b = fitShadow(far.rays, ground, basis, 2048, 2000);
    expect(a.texel).toBeLessThan(b.texel);
    expect(a.texel).toBeLessThan(0.1);
  });

  it("moves in whole texels and keeps its size while the camera pans", () => {
    const first = fitShadow(view(128, 128, 0).rays, ground, basis, 1024, 2000);
    for (let i = 1; i <= 40; i++) {
      const f = fitShadow(view(128 + i * 0.037, 128 + i * 0.021, 0).rays, ground, basis, 1024, 2000);
      expect([f.halfWidth, f.halfHeight, f.far]).toEqual([first.halfWidth, first.halfHeight, first.far]);
      for (const [axis, half] of [
        [basis.right, f.halfWidth],
        [basis.up, f.halfHeight],
      ] as const) {
        const texel = (2 * half) / 1024;
        const steps = (dot(f.target, axis) - dot(first.target, axis)) / texel;
        expect(steps).toBeCloseTo(Math.round(steps), 6);
      }
    }
  });
});

describe("Auto shadows", () => {
  const run = (auto: AutoShadows, from: number, ms: number, frame: number) => {
    let changes = 0;
    for (let t = from; t < from + ms; t += frame) {
      if (auto.update(t, () => Array.from({ length: 120 }, () => frame))) changes++;
    }
    return changes;
  };

  it("starts from the GPU", () => {
    expect(startingShadowLevel("ANGLE (NVIDIA, NVIDIA GeForce RTX 3060)")).toBe("high");
    expect(startingShadowLevel("ANGLE (AMD, AMD Radeon RX 6700 XT)")).toBe("high");
    expect(startingShadowLevel("ANGLE (AMD, AMD Radeon 680M (radeonsi rembrandt))")).toBe("low");
    expect(startingShadowLevel("ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics)")).toBe("low");
    expect(startingShadowLevel("")).toBe("low");
    expect(startingShadowLevel("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))")).toBe("off");
    expect(startingShadowLevel("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe("off");
  });

  it("stays put on a frame time within budget", () => {
    const auto = new AutoShadows("high");
    expect(run(auto, 0, 60_000, 16.7)).toBe(0);
    expect(auto.level).toBe("high");
  });

  /** Plays 0.1 s at a time, with a pace that depends on the level, and returns every level it went through. */
  const play = (auto: AutoShadows, from: number, ms: number, pace: (level: string) => number) => {
    const levels: string[] = [auto.level];
    for (let t = from; t < from + ms; t += 100) {
      if (auto.update(t, () => new Array<number>(120).fill(pace(auto.level)))) levels.push(auto.level);
    }
    return levels;
  };

  it("steps down one level at a time after sustained slow frames, and stays down when that helped", () => {
    const auto = new AutoShadows("high");
    expect(run(auto, 0, SETTLE_MS + OVER_BUDGET_FOR_MS - 500, 40)).toBe(0);
    expect(run(auto, SETTLE_MS + OVER_BUDGET_FOR_MS - 500, 1500, 40)).toBe(1);
    expect(auto.level).toBe("low");
    // Slowness right after the step is not held against the new level.
    expect(run(auto, SETTLE_MS + OVER_BUDGET_FOR_MS + 1000, SETTLE_MS - 1500, 30)).toBe(0);
    expect(run(auto, 30_000, OVER_BUDGET_FOR_MS + 1000, 30)).toBe(1);
    expect(auto.level).toBe("off");
    expect(run(auto, 60_000, 60_000, 8)).toBe(0);
    expect(auto.level).toBe("off");
  });

  it.each([
    ["a 50 Hz screen", 20],
    ["a 30 fps battery saver", 33.3],
  ])("brings shadows back when turning them off gains nothing: %s", (_name, pace) => {
    for (const start of ["high", "low"] as const) {
      const auto = new AutoShadows(start);
      const down = start === "high" ? ["high", "low", "off"] : ["low", "off"];
      expect(play(auto, 0, 120_000, () => pace)).toEqual([...down, start]);
    }
  });

  it("still steps down when frames get slower than that pace", () => {
    const auto = new AutoShadows("low");
    expect(play(auto, 0, 60_000, () => 20)).toEqual(["low", "off", "low"]);
    expect(play(auto, 60_000, 60_000, (level) => (level === "low" ? 40 : 20))).toEqual(["low", "off"]);
  });

  it("tries off before it decides that shadows are not the cause", () => {
    // Vsync hides what the first step gained.
    const auto = new AutoShadows("high");
    const pace = (level: string) => (level === "off" ? 16.7 : 33.3);
    expect(play(auto, 0, 120_000, pace)).toEqual(["high", "low", "off"]);
  });

  it("forgives a short spike", () => {
    const auto = new AutoShadows("high");
    run(auto, 0, SETTLE_MS, 16);
    for (let k = 0; k < 10; k++) {
      expect(run(auto, 10_000 + k * 4000, OVER_BUDGET_FOR_MS - 1000, 40)).toBe(0);
      expect(run(auto, 10_000 + k * 4000 + 2000, 2000, 16)).toBe(0);
    }
  });
});

describe("toon light", () => {
  it("has four rising bands", () => {
    const bands = [0, 0.4, 0.7, 1].map((x) => rampValue(x));
    expect(bands).toEqual([...bands].sort((a, b) => a - b));
    expect(new Set(bands).size).toBe(4);
  });

  it("tints without changing brightness: warm sun, cool shade", () => {
    const sun = lightTint(BIOMES.canyon.sun, LIGHT_RIG.sunTint);
    const shade = lightTint(BIOMES.canyon.ambient, LIGHT_RIG.shadeTint);
    for (const c of [sun, shade]) expect(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]).toBeCloseTo(1);
    expect(sun[0]).toBeGreaterThan(sun[2]);
    expect(shade[2]).toBeGreaterThan(shade[0]);
  });
});

describe("what casts shadows", () => {
  const entities = [
    { id: 1, type: EntityType.Unit, owner: 0, x: 3, z: 3 },
    { id: 2, type: EntityType.Unit, owner: 1, x: 9, z: 9 },
  ];

  it("gives units hidden by fog neither a caster nor a blob", () => {
    const fog = new FogView();
    fog.resize(8, 8);
    const visible = new Uint32Array(2);
    visible[0] = 1 << 9; // the cell of (3, 3); (9, 9) stays unseen
    fog.apply({ visible, explored: visible, allies: 1 });
    const snap = fog.filter(makeSnapshot(1, entities), new Int32Array(SNAPSHOT_INTS));
    const units = new UnitsRenderer(new Scene());
    units.setBlobShadows(true);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 0);
    expect(units.instances).toBe(1);
    expect(units.blobs.count).toBe(1);
    expect(units.meshes.every((m) => m.castShadow && m.receiveShadow)).toBe(true);
    expect(units.blobs.castShadow).toBe(false);
    units.setBlobShadows(false);
    units.update(snap, interp, () => 0);
    expect(units.blobs.visible).toBe(false);
  });
});
