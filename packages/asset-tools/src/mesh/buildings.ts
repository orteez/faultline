/**
 * Placeholder buildings (GDD "Base building and economy" table + turret variants), per faction.
 * Footprints follow the socket grid: hub 12 m, socket buildings 8 m, turrets 4 m.
 */
import type { FactionId } from "@faultline/art-tokens";
import type { Vec3 } from "./geometry.ts";
import type { Style } from "./style.ts";

export interface BuildingSpec {
  contentId: string;
  build: (s: Style) => void;
}

function plinth(s: Style, w: number, d: number): void {
  s.slab([0, 0.25, 0], [w, 0.5, d], "dark");
}

function ring(n: number, r: number, fn: (p: Vec3, i: number) => void): void {
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + Math.PI / 4;
    fn([Math.cos(a) * r, 0, Math.sin(a) * r], i);
  }
}

const hub = (s: Style) => {
  plinth(s, 12, 12);
  if (s.blocky) {
    s.mass([0, 2.0, 0], [9, 3.2, 9], "team");
    s.mass([0, 4.6, 0], [5.5, 2.4, 5.5], "secondary");
    s.mass([0, 7.4, -0.5], [2.6, 3.6, 2.6], "team");
    s.block([0, 9.4, -0.5], [3.2, 0.4, 3.2], "energy");
    ring(4, 5.4, (p) => s.slab([p[0], 1.6, p[2]], [1.6, 3.2, 1.6], "primary"));
    s.ornament([1.6, 6.0, 1.2], 2.0);
  } else {
    s.dome([0, 0.5, 0], [10, 4.2, 10], "team");
    s.mass([0, 5.4, 0], [4.4, 3.2, 4.4], "teamDark");
    s.spike([0, 6.5, 0], [0, 1, 0], 5.0, 0.7, "crystal");
    ring(5, 5.0, (p) => s.spike([p[0], 0.5, p[2]], [p[0] * 0.2, 1, p[2] * 0.2], 3.4, 0.4, "secondary"));
  }
};

const extractor = (s: Style) => {
  plinth(s, 8, 8);
  if (s.blocky) {
    s.mass([0, 1.6, 0], [5.6, 2.4, 5.6], "team");
    s.tube([1.2, 2.8, 1.2], [1.2, 6.5, 1.2], 0.5, "dark");
    s.block([0, 3.2, -1.0], [3.0, 1.0, 2.0], "secondary");
    s.limb([-2.0, 2.8, 1.5], [0.6, 5.8, 1.5], 0.25, "primary");
    s.ornament([-1.6, 3.6, -1.4], 1.2);
  } else {
    s.dome([0, 0.5, 0], [6, 2.8, 6], "team");
    s.ball([0, 3.6, 0], [2.6, 2.6, 2.6], "energy");
    ring(3, 2.4, (p) => s.limb([p[0], 0.5, p[2]], [p[0] * 0.3, 4.6, p[2] * 0.3], 0.35, "teamDark"));
  }
};

const reactor = (s: Style) => {
  plinth(s, 8, 8);
  if (s.blocky) {
    s.tube([0, 0.5, 0], [0, 5.5, 0], 2.6, "team", 0.75);
    s.tube([0, 5.5, 0], [0, 6.6, 0], 1.4, "energy");
    ring(4, 3.2, (p) => s.slab([p[0], 1.8, p[2]], [1.0, 2.6, 1.0], "secondary"));
  } else {
    s.ball([0, 3.2, 0], [5.4, 5.4, 5.4], "team");
    s.ball([0, 3.4, 0], [3.2, 3.2, 3.2], "energy");
    ring(4, 3.0, (p) => s.spike([p[0], 0.5, p[2]], [p[0] * 0.3, 1, p[2] * 0.3], 4.2, 0.4, "crystal"));
  }
};

const barracks = (s: Style) => {
  plinth(s, 8, 8);
  if (s.blocky) {
    s.mass([0, 1.9, -0.5], [6.8, 2.8, 5.6], "team");
    s.block([0, 1.5, 2.6], [3.0, 2.0, 0.4], "dark");
    s.mass([2.2, 4.0, -1.2], [2.0, 1.6, 2.4], "secondary");
    s.slab([-1.5, 3.6, -1.2], [2.6, 0.6, 3.2], "primary");
    s.ornament([2.4, 4.8, -1.4], 1.4);
  } else {
    s.dome([0, 0.5, -0.4], [7, 3.6, 6], "team");
    s.ball([0, 1.4, 2.6], [2.8, 2.2, 1.0], "dark");
    s.ornament([1.6, 3.6, -1.0], 1.8);
  }
};

const foundry = (s: Style) => {
  plinth(s, 8, 8);
  if (s.blocky) {
    s.mass([0, 2.4, -0.6], [7.0, 3.8, 5.4], "team");
    s.block([0, 1.8, 2.3], [4.6, 2.8, 0.4], "dark");
    s.tube([2.5, 4.2, -2.0], [2.5, 7.5, -2.0], 0.55, "secondary");
    s.tube([1.2, 4.2, -2.0], [1.2, 6.6, -2.0], 0.45, "secondary");
    s.slab([-2.0, 4.8, -1.0], [2.4, 1.0, 3.0], "primary");
  } else {
    s.dome([0, 0.5, -0.4], [7.4, 4.0, 6.4], "team");
    s.ball([0, 1.6, 2.7], [3.8, 2.6, 1.0], "dark");
    s.mirrorX(() => s.spike([2.0, 3.4, -1.6], [0.3, 1, -0.2], 3.4, 0.35, "secondary"));
    s.ornament([0, 4.2, -1.2], 1.6);
  }
};

const airpad = (s: Style) => {
  plinth(s, 8, 8);
  s.slab([0.6, 0.8, 0.6], [6.2, 0.5, 6.2], "team");
  s.block([0.6, 1.1, 0.6], [3.0, 0.08, 0.5], "accent");
  s.block([0.6, 1.1, 0.6], [0.5, 0.08, 3.0], "accent");
  if (s.blocky) {
    s.mass([-3.0, 2.8, -3.0], [1.6, 4.4, 1.6], "teamDark");
    s.slab([-3.0, 5.4, -3.0], [2.4, 0.8, 2.4], "glass");
  } else {
    s.limb([-3.0, 0.5, -3.0], [-2.6, 5.0, -2.6], 0.5, "teamDark");
    s.ball([-2.6, 5.4, -2.6], [1.8, 1.8, 1.8], "energy");
  }
  ring(4, 3.7, (p) => s.detail(0, () => s.block([p[0] + 0.6, 1.2, p[2] + 0.6], [0.35, 0.3, 0.35], "energy")));
};

const leaderShrine = (s: Style) => {
  plinth(s, 8, 8);
  if (s.blocky) {
    s.mass([0, 1.4, 0], [5.0, 1.8, 5.0], "team");
    s.mass([0, 3.6, 0], [2.6, 2.6, 2.6], "teamDark");
    s.slab([0, 6.2, 0], [1.2, 2.6, 1.2], "accent", [0, 45, 0]);
    ring(4, 2.6, (p) => s.spike([p[0], 2.4, p[2]], [0, 1, 0], 3.0, 0.2, "energy"));
  } else {
    s.dome([0, 0.5, 0], [6.4, 2.8, 6.4], "team");
    s.spike([0, 2.4, 0], [0, 1, 0], 6.0, 0.65, "crystal");
    ring(6, 2.6, (p) => s.spike([p[0], 0.8, p[2]], [p[0] * 0.4, 1, p[2] * 0.4], 2.6, 0.3, "teamDark"));
  }
};

function turret(kind: "ground" | "air" | "anchor") {
  return (s: Style) => {
    plinth(s, 4, 4);
    if (s.blocky) s.mass([0, 1.3, 0], [2.8, 1.6, 2.8], "team");
    else s.dome([0, 0.5, 0], [3.0, 1.8, 3.0], "team");
    if (kind === "ground") {
      s.mass([0, 2.6, 0], [1.8, 1.0, 1.8], "team");
      s.barrel([0, 2.6, 0.5], [0, 2.7, 3.0], 0.2);
    } else if (kind === "air") {
      s.mass([0, 2.5, 0], [1.6, 0.9, 1.6], "team");
      s.mirrorX(() => s.barrel([0.4, 2.7, 0.2], [0.5, 4.6, 1.2], 0.13));
    } else {
      // terrain anchor: tall spire that stops enemy terraforming (15 m radius)
      s.tube([0, 2.0, 0], [0, 5.2, 0], 0.4, "teamDark");
      s.ball([0, 5.6, 0], [1.4, 1.4, 1.4], "energy", [0, 0, 0], s.blocky);
      s.detail(0, () => ring(3, 1.3, (p) => s.limb([p[0], 1.6, p[2]], [0, 4.6, 0], 0.12, "dark")));
    }
  };
}

export const BUILDINGS: readonly BuildingSpec[] = [
  { contentId: "hub", build: hub },
  { contentId: "extractor", build: extractor },
  { contentId: "reactor", build: reactor },
  { contentId: "barracks", build: barracks },
  { contentId: "foundry", build: foundry },
  { contentId: "airpad", build: airpad },
  { contentId: "leader_shrine", build: leaderShrine },
  { contentId: "turret_ground", build: turret("ground") },
  { contentId: "turret_air", build: turret("air") },
  { contentId: "turret_anchor", build: turret("anchor") },
];

/** `faction_role_tier`: role = content id in kebab-case, tier = t1 (sockets are tier-agnostic). */
export function buildingFileBase(faction: FactionId, b: BuildingSpec): string {
  return `${faction}_${b.contentId.replace(/_/g, "-")}_t1`;
}
