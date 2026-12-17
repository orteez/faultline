/**
 * Faction shape language as code. Archetypes describe *what* a model is (hull here, barrel there);
 * the Style decides *how* it looks: Vanguard = blocky, chamfered, flat-shaded hard edges;
 * Verdant = rounded, smooth-shaded masses with tapered limbs, spikes and crystals; Neutral = props.
 *
 * `d` (detail) scales segment counts so one archetype yields every LOD; `lod` lets archetypes drop
 * small parts on lighter LODs.
 */
import type { AtlasKind, SlotName } from "@faultline/art-tokens";
import type { MeshBuilder } from "./builder.ts";
import {
  along,
  box,
  capsule,
  crystal,
  cylinder,
  type Geo,
  type Mat4,
  mul,
  roundedBox,
  sphere,
  trs,
  type Vec3,
  v3,
} from "./geometry.ts";

export class Style {
  readonly b: MeshBuilder;
  readonly kind: AtlasKind;
  readonly d: number;
  readonly lod: number;
  /** Parent transform applied to every part (used for mirroring/instancing sub-assemblies). */
  private stack: Mat4[] = [];

  constructor(b: MeshBuilder, kind: AtlasKind, d: number, lod: number) {
    this.b = b;
    this.kind = kind;
    this.d = d;
    this.lod = lod;
  }

  get blocky(): boolean {
    return this.kind === "vanguard";
  }

  seg(base: number, min = 3): number {
    return Math.max(min, Math.round(base * this.d));
  }

  /** Only build `fn` when the current LOD index is <= maxLod (detail parts). */
  detail(maxLod: number, fn: () => void): void {
    if (this.lod <= maxLod) fn();
  }

  /** Run fn with an extra parent transform. */
  with(m: Mat4, fn: () => void): void {
    this.stack.push(m);
    try {
      fn();
    } finally {
      this.stack.pop();
    }
  }

  /** Mirror fn across X (left/right symmetry). */
  mirrorX(fn: (side: 1 | -1) => void): void {
    fn(1);
    this.with(trs([0, 0, 0], [0, 0, 0], [-1, 1, 1]), () => fn(-1));
  }

  raw(g: Geo, m: Mat4, slot: SlotName, flat = this.blocky): void {
    let world = m;
    for (let i = this.stack.length - 1; i >= 0; i--) world = mul(this.stack[i] as Mat4, world);
    this.b.add(g, world, { slot, flat });
  }

  /** Main body mass. Vanguard: chamfered box. Verdant/neutral: ellipsoid. */
  mass(c: Vec3, size: Vec3, slot: SlotName, rot: Vec3 = [0, 0, 0]): void {
    if (this.blocky) this.raw(roundedBox(this.seg(2.2, 2), 0.14), trs(c, rot, size), slot, true);
    else this.raw(sphere(this.seg(12, 5), this.seg(7, 3)), trs(c, rot, size), slot, false);
  }

  /** Hard box regardless of faction (cheap greebles, decks). */
  block(c: Vec3, size: Vec3, slot: SlotName, rot: Vec3 = [0, 0, 0]): void {
    this.raw(box(), trs(c, rot, size), slot, true);
  }

  /** Chamfered box regardless of faction. */
  slab(c: Vec3, size: Vec3, slot: SlotName, rot: Vec3 = [0, 0, 0]): void {
    this.raw(roundedBox(this.seg(2, 2), 0.12), trs(c, rot, size), slot, true);
  }

  /** Ellipsoid regardless of faction. */
  ball(c: Vec3, size: Vec3, slot: SlotName, rot: Vec3 = [0, 0, 0], flat = false): void {
    this.raw(sphere(this.seg(10, 4), this.seg(6, 3)), trs(c, rot, size), slot, flat);
  }

  /** Half-ellipsoid dome sitting on c (c = center of base). */
  dome(c: Vec3, size: Vec3, slot: SlotName): void {
    if (this.blocky) {
      this.raw(
        cylinder(4, 0.32, 0.5),
        trs([c[0], c[1] + size[1] / 2, c[2]], [0, 45, 0], [size[0] * 1.4, size[1], size[2] * 1.4]),
        slot,
        true,
      );
    } else {
      this.raw(
        sphere(this.seg(12, 5), this.seg(5, 2), 0.5, 1),
        trs(c, [0, 0, 0], [size[0], size[1] * 2, size[2]]),
        slot,
        false,
      );
    }
  }

  /** Limb segment from a to b. Vanguard: square beam. Verdant: tapered smooth tube. */
  limb(a: Vec3, b: Vec3, r: number, slot: SlotName): void {
    if (this.blocky) this.raw(box(), along(a, b, r * 2), slot, true);
    else this.raw(cylinder(this.seg(6, 3), 0.32, 0.5, false), along(a, b, r * 2), slot, false);
  }

  /** Round tube regardless of faction (pipes, barrels, pillars). */
  tube(a: Vec3, b: Vec3, r: number, slot: SlotName, rTopFrac = 1): void {
    this.raw(cylinder(this.seg(8, 4), 0.5 * rTopFrac, 0.5), along(a, b, r * 2), slot, this.blocky);
  }

  /** Weapon barrel from breech a to muzzle b. Vanguard adds a muzzle brake; Verdant a bulb. */
  barrel(a: Vec3, b: Vec3, r: number, slot: SlotName = "dark"): void {
    if (this.blocky) {
      this.raw(cylinder(this.seg(8, 4)), along(a, b, r * 2), slot, true);
      this.detail(1, () => {
        const dir = v3.norm(v3.sub(b, a));
        this.raw(box(), along(v3.sub(b, v3.scale(dir, r * 2.2)), b, r * 3.2), slot, true);
      });
    } else {
      this.raw(cylinder(this.seg(8, 4), 0.32, 0.5), along(a, b, r * 2), slot, false);
      this.detail(1, () => this.ball(b, [r * 2.6, r * 2.6, r * 2.6], "energy"));
    }
  }

  /** Wheel with axle along X. */
  wheel(c: Vec3, r: number, w: number, slot: SlotName = "joint"): void {
    this.raw(cylinder(this.seg(10, 5)), trs(c, [0, 0, 90], [r * 2, w, r * 2]), slot, true);
  }

  /** Spike / crystal / antenna from base along dir. */
  spike(base: Vec3, dir: Vec3, len: number, r: number, slot: SlotName = "crystal"): void {
    const tip = v3.add(base, v3.scale(v3.norm(dir), len));
    if (this.blocky) this.raw(box(), along(base, tip, r * 2), slot, true);
    else this.raw(crystal(this.seg(5, 3)), along(base, tip, r * 3.2), slot, true);
  }

  /** Two-segment insect/mech leg from hip to foot with a raised knee. */
  leg(hip: Vec3, foot: Vec3, kneeLift: number, r: number, slot: SlotName): void {
    const knee: Vec3 = [
      (hip[0] + foot[0]) / 2 + (foot[0] - hip[0]) * 0.25,
      Math.max(hip[1], foot[1]) + kneeLift,
      (hip[2] + foot[2]) / 2,
    ];
    this.limb(hip, knee, r, slot);
    this.limb(knee, foot, r * 0.8, slot);
    this.detail(0, () => this.ball(knee, [r * 2.4, r * 2.4, r * 2.4], "joint", [0, 0, 0], this.blocky));
  }

  /**
   * Ground locomotion under a hull spanning length (Z) x width (X). Vanguard: tracks or wheels.
   * Verdant: insect legs (pairs).
   */
  locomotion(kind: "tracks" | "wheels", length: number, width: number, height: number, pairs = 3): void {
    if (this.blocky) {
      if (kind === "tracks") {
        this.mirrorX(() => {
          this.slab([width / 2, height / 2, 0], [width * 0.28, height, length], "joint");
          this.detail(1, () => {
            for (let i = 0; i < pairs; i++) {
              const z = -length / 2 + ((i + 0.5) * length) / pairs;
              this.wheel([width / 2 + width * 0.15, height * 0.45, z], height * 0.38, width * 0.04, "dark");
            }
          });
        });
      } else {
        this.mirrorX(() => {
          for (let i = 0; i < pairs; i++) {
            const z = pairs === 1 ? 0 : -length / 2 + (i * length) / (pairs - 1);
            this.wheel([width / 2, height / 2, z * 0.8], height / 2, width * 0.22, "joint");
          }
        });
      }
    } else {
      const legR = Math.max(0.08, width * 0.06);
      this.mirrorX(() => {
        for (let i = 0; i < pairs; i++) {
          const z = pairs === 1 ? 0 : -length / 2 + (i * length) / (pairs - 1);
          this.leg([width * 0.3, height * 1.1, z * 0.7], [width * 0.75, 0, z * 1.05], height * 0.6, legR, "dark");
        }
      });
    }
  }

  /** Flat wing / fin: Vanguard slab, Verdant flattened ellipsoid. */
  wing(c: Vec3, size: Vec3, slot: SlotName, rot: Vec3 = [0, 0, 0]): void {
    if (this.blocky) this.slab(c, size, slot, rot);
    else this.ball(c, size, slot, rot);
  }

  /** Faction ornament: Vanguard antenna + vent; Verdant crystal cluster. */
  ornament(c: Vec3, scale: number): void {
    this.detail(1, () => {
      if (this.blocky) {
        this.spike(c, [0.15, 1, -0.2], scale * 1.2, scale * 0.04, "dark");
        this.block([c[0] - scale * 0.3, c[1] + scale * 0.05, c[2]], [scale * 0.3, scale * 0.12, scale * 0.3], "accent");
      } else {
        this.spike(c, [0, 1, 0], scale, scale * 0.14, "crystal");
        this.spike([c[0] + scale * 0.15, c[1], c[2]], [0.5, 1, 0.2], scale * 0.7, scale * 0.11, "crystal");
        this.detail(0, () =>
          this.spike(
            [c[0] - scale * 0.12, c[1], c[2] + scale * 0.1],
            [-0.5, 1, -0.3],
            scale * 0.6,
            scale * 0.1,
            "crystal",
          ),
        );
      }
    });
  }
}

export { capsule };
