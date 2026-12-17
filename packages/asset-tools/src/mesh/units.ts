/**
 * Placeholder unit archetypes, one per GDD role (Units and factions table). Each archetype is
 * faction-agnostic in *silhouette* (role identity, 24 px readable) and faction-specific in *shape
 * language* via Style. Models face +Z, sit on y = 0, in meters.
 *
 * Team mask: the biggest readable surfaces use the `team` slot so coverage stays >= 30%.
 */
import type { FactionId } from "@faultline/art-tokens";
import type { Vec3 } from "./geometry.ts";
import { trs } from "./geometry.ts";
import { capsule, type Style } from "./style.ts";

export type UnitRole =
  | "starter-infantry"
  | "anti-vehicle-infantry"
  | "terraformer"
  | "scout"
  | "main-tank"
  | "anti-air"
  | "aircraft"
  | "artillery"
  | "super";

export interface UnitSpec {
  /** Content id in @faultline/content (packages/content/src/units.ts). */
  contentId: string;
  name: string;
  faction: FactionId;
  role: UnitRole;
  tier: 1 | 2 | 3;
  build: (s: Style) => void;
}

// ---------------------------------------------------------------- shared helpers

function soldier(s: Style, at: Vec3, weapon: "rifle" | "tube", scale = 1): void {
  const k = scale;
  const [x, , z] = at;
  // body capsule (team), head, weapon
  s.raw(
    capsule(s.seg(7, 4), s.seg(4, 2), 0.32),
    trs([x, 0.75 * k, z], [0, 0, 0], [0.75 * k, 1.5 * k, 0.6 * k]),
    "team",
    s.blocky,
  );
  if (s.blocky) s.slab([x, 1.62 * k, z], [0.42 * k, 0.36 * k, 0.44 * k], "secondary");
  else s.ball([x, 1.6 * k, z + 0.05], [0.42 * k, 0.4 * k, 0.5 * k], "secondary");
  if (weapon === "rifle") {
    s.block([x + 0.28 * k, 1.0 * k, z + 0.35 * k], [0.12 * k, 0.14 * k, 0.9 * k], "dark");
  } else {
    s.tube([x + 0.3 * k, 1.35 * k, z - 0.7 * k], [x + 0.3 * k, 1.45 * k, z + 0.9 * k], 0.17 * k, "teamDark");
  }
  s.detail(1, () => {
    if (s.blocky) s.slab([x, 1.05 * k, z - 0.32 * k], [0.5 * k, 0.6 * k, 0.28 * k], "primary");
    else s.spike([x, 1.25 * k, z - 0.22 * k], [0, 0.6, -1], 0.6 * k, 0.07 * k, "crystal");
  });
}

function bug(s: Style, at: Vec3, scale: number): void {
  const [x, , z] = at;
  const k = scale;
  // horizontal capsule body with spikes (Verdant "thorn")
  s.raw(
    capsule(s.seg(7, 4), s.seg(4, 2), 0.3),
    trs([x, 0.55 * k, z], [90, 0, 0], [0.8 * k, 1.5 * k, 0.65 * k]),
    "team",
    false,
  );
  s.ball([x, 0.7 * k, z + 0.72 * k], [0.5 * k, 0.45 * k, 0.45 * k], "secondary");
  s.spike([x, 0.85 * k, z], [0, 1, -0.6], 0.7 * k, 0.09 * k, "crystal");
  s.detail(1, () => {
    s.spike([x + 0.2 * k, 0.8 * k, z - 0.3 * k], [0.6, 1, -0.4], 0.5 * k, 0.07 * k, "crystal");
    s.spike([x - 0.2 * k, 0.8 * k, z - 0.3 * k], [-0.6, 1, -0.4], 0.5 * k, 0.07 * k, "crystal");
  });
  s.detail(0, () => {
    for (const side of [1, -1])
      for (const dz of [-0.3, 0.3])
        s.limb([x + side * 0.2 * k, 0.45 * k, z + dz * k], [x + side * 0.6 * k, 0, z + dz * 1.4 * k], 0.05 * k, "dark");
  });
}

// ---------------------------------------------------------------- archetypes

const starterInfantry = (s: Style) => {
  if (s.blocky) {
    const spots: Vec3[] = [
      [0, 0, 1.1],
      [-1.1, 0, 0.3],
      [1.1, 0, 0.3],
      [-0.6, 0, -0.9],
      [0.6, 0, -0.9],
    ];
    for (const p of spots) soldier(s, p, "rifle");
  } else {
    const spots: Vec3[] = [
      [0, 0, 1.2],
      [-1.0, 0, 0.5],
      [1.0, 0, 0.5],
      [-1.4, 0, -0.7],
      [1.4, 0, -0.7],
      [0, 0, -0.4],
      [0, 0, -1.6],
    ];
    for (const p of spots) bug(s, p, 0.8);
  }
};

const antiVehicleInfantry = (s: Style) => {
  const spots: Vec3[] = [
    [0, 0, 0.8],
    [-1.1, 0, -0.4],
    [1.1, 0, -0.4],
  ];
  if (s.blocky) for (const p of spots) soldier(s, p, "tube", 1.05);
  else
    for (const [x, , z] of spots) {
      // spitter: upright bulb creature with acid sac and forward nozzle
      s.raw(capsule(s.seg(8, 4), s.seg(4, 2), 0.35), trs([x, 0.85, z], [0, 0, 0], [1.0, 1.7, 0.9]), "team", false);
      s.ball([x, 1.4, z - 0.45], [0.9, 0.9, 0.9], "energy");
      s.barrel([x, 1.3, z + 0.2], [x, 1.55, z + 1.1], 0.16, "secondary");
      s.detail(1, () => s.spike([x, 1.7, z - 0.2], [0, 1, -0.5], 0.6, 0.08, "crystal"));
    }
};

const terraformer = (s: Style) => {
  if (s.blocky) {
    s.locomotion("tracks", 4.2, 3.0, 0.9);
    s.mass([0, 1.25, -0.2], [2.4, 1.0, 3.2], "team");
    s.mass([0, 2.15, -0.7], [1.5, 1.0, 1.4], "teamDark");
    s.block([0, 2.2, -0.05], [1.3, 0.55, 0.06], "glass");
    // the blade: wide, tall, slightly tilted — the role's silhouette
    s.slab([0, 0.85, 2.55], [3.8, 1.5, 0.35], "primary", [-12, 0, 0]);
    s.limb([1.0, 1.1, 0.8], [1.2, 0.9, 2.3], 0.13, "dark");
    s.limb([-1.0, 1.1, 0.8], [-1.2, 0.9, 2.3], 0.13, "dark");
    s.detail(1, () => s.tube([0.8, 2.0, -1.5], [0.8, 3.1, -1.5], 0.12, "dark"));
    s.ornament([-0.6, 2.65, -0.9], 0.8);
  } else {
    s.locomotion("tracks", 3.6, 2.8, 0.7, 3);
    s.mass([0, 1.25, -0.2], [2.6, 1.5, 3.8], "team");
    s.dome([0, 1.5, -0.4], [2.2, 0.9, 3.0], "primary");
    // shovel mandibles
    s.mirrorX(() => s.ball([0.75, 0.75, 2.2], [1.3, 0.45, 1.6], "secondary", [0, -20, -15]));
    s.ornament([0, 2.3, -0.6], 1.0);
  }
};

const scout = (s: Style) => {
  if (s.blocky) {
    s.locomotion("wheels", 2.6, 2.2, 0.9, 2);
    s.mass([0, 1.0, 0], [1.9, 0.7, 3.4], "team");
    s.block([0, 1.45, 0.75], [1.6, 0.25, 0.9], "secondary");
    s.limb([0.75, 1.35, -0.3], [0.75, 2.0, -0.3], 0.07, "dark");
    s.limb([-0.75, 1.35, -0.3], [-0.75, 2.0, -0.3], 0.07, "dark");
    s.limb([-0.8, 2.0, -0.3], [0.8, 2.0, -0.3], 0.07, "dark");
    s.barrel([0, 2.05, -0.3], [0, 2.15, 0.9], 0.07);
    s.ornament([0.6, 1.4, -1.4], 0.9);
  } else {
    s.mass([0, 0.85, 0], [1.4, 0.7, 2.6], "team");
    s.ball([0, 1.0, 1.35], [0.8, 0.6, 0.9], "secondary");
    s.mirrorX(() => {
      for (const z of [-0.9, -0.1, 0.7, 1.3]) s.leg([0.4, 0.95, z * 0.8], [1.5, 0, z * 1.2], 0.7, 0.07, "dark");
    });
    s.spike([0, 1.0, -1.2], [0, 0.5, -1], 1.1, 0.12, "crystal");
  }
};

const mainTank = (s: Style) => {
  if (s.blocky) {
    s.locomotion("tracks", 5.6, 3.6, 1.0, 4);
    s.mass([0, 1.35, 0], [3.0, 0.9, 5.0], "team");
    s.mass([0, 2.2, -0.3], [2.2, 0.85, 2.4], "team");
    s.block([0, 2.0, 1.6], [2.6, 0.2, 1.4], "secondary", [10, 0, 0]);
    s.barrel([0, 2.2, 0.8], [0, 2.3, 4.4], 0.2);
    s.detail(1, () => s.slab([0, 2.3, 4.2], [0.75, 0.75, 0.9], "primary"));
    s.ornament([0.7, 2.6, -1.0], 0.8);
  } else {
    s.locomotion("tracks", 4.4, 3.6, 0.8, 3);
    s.mass([0, 1.5, 0], [3.6, 1.6, 5.0], "team");
    s.dome([0, 1.9, -0.2], [3.0, 1.3, 4.0], "team");
    s.spike([0, 1.6, 2.2], [0, 0.25, 1], 2.0, 0.28, "secondary");
    s.ornament([0, 3.1, -0.6], 1.3);
    s.detail(1, () => {
      s.spike([1.0, 2.6, -1.4], [0.5, 1, -0.4], 1.0, 0.13, "crystal");
      s.spike([-1.0, 2.6, -1.4], [-0.5, 1, -0.4], 1.0, 0.13, "crystal");
    });
  }
};

const antiAir = (s: Style) => {
  if (s.blocky) {
    s.mirrorX(() => {
      s.leg([0.8, 2.4, 0], [1.3, 0, 0.3], 0.5, 0.22, "dark");
      s.slab([1.3, 0.15, 0.4], [0.7, 0.3, 1.1], "joint");
    });
    s.mass([0, 2.7, 0], [2.2, 1.2, 2.0], "team");
    s.mirrorX(() => s.barrel([0.45, 3.0, 0.2], [0.55, 4.8, 1.5], 0.13));
    s.block([0, 3.35, -0.4], [1.6, 0.25, 1.0], "secondary");
    s.ornament([-0.8, 3.3, -0.7], 0.8);
  } else {
    s.mirrorX(() => {
      s.leg([0.5, 2.4, 0.5], [1.5, 0, 1.3], 0.8, 0.13, "dark");
      s.leg([0.5, 2.4, -0.5], [1.5, 0, -1.3], 0.8, 0.13, "dark");
    });
    s.mass([0, 2.8, 0], [2.0, 1.5, 2.0], "team");
    for (const [x, z] of [
      [0.45, 0.3],
      [-0.45, 0.3],
      [0, -0.4],
    ] as [number, number][]) {
      s.barrel([x, 3.2, z], [x * 1.8, 4.9, z * 1.6 + 0.6], 0.17, "secondary");
    }
    s.ornament([0, 3.4, -0.6], 0.7);
  }
};

const aircraft = (s: Style) => {
  if (s.blocky) {
    s.mass([0, 1.0, 0], [1.6, 1.1, 4.6], "team");
    s.wing([0, 1.15, -0.2], [6.4, 0.2, 1.4], "team");
    s.mirrorX(() => s.tube([2.6, 0.7, -0.6], [2.6, 0.7, 0.6], 0.42, "dark"));
    s.block([0, 1.7, -2.0], [0.2, 1.0, 0.9], "secondary");
    s.block([0, 1.2, 2.0], [1.0, 0.45, 0.8], "glass");
    s.mirrorX(() => s.barrel([0.6, 0.5, 1.6], [0.6, 0.5, 2.9], 0.08));
  } else {
    s.wing([0, 1.0, 0], [6.4, 0.45, 3.6], "team");
    s.mass([0, 1.15, 0.4], [1.4, 0.8, 3.2], "secondary");
    s.limb([0, 1.0, -1.3], [0, 1.2, -3.6], 0.18, "primary");
    s.spike([0, 1.4, 0], [0, 1, -0.8], 1.0, 0.15, "crystal");
    s.detail(1, () => s.mirrorX(() => s.spike([2.2, 1.0, -0.6], [1, 0.2, -1], 1.1, 0.12, "crystal")));
  }
};

const artillery = (s: Style) => {
  if (s.blocky) {
    s.locomotion("wheels", 4.0, 3.0, 1.0, 3);
    s.mass([0, 1.25, -0.4], [2.6, 0.9, 4.0], "team");
    s.mass([0, 1.95, -0.8], [1.6, 0.7, 1.6], "team");
    // the long barrel — artillery's silhouette
    s.barrel([0, 2.0, -1.0], [0, 4.6, 3.6], 0.22);
    s.block([0, 1.9, 0.4], [0.7, 0.5, 1.2], "secondary", [-25, 0, 0]);
    s.ornament([0.9, 1.8, -2.0], 0.7);
  } else {
    s.locomotion("tracks", 3.6, 2.8, 0.8, 3);
    s.mass([0, 1.4, -0.6], [2.4, 1.4, 3.0], "team");
    s.ball([0, 2.2, -1.5], [1.6, 1.4, 1.6], "energy");
    // arched neck to a nozzle
    const pts: Vec3[] = [
      [0, 1.8, 0.4],
      [0, 3.0, 1.2],
      [0, 3.9, 2.3],
      [0, 4.2, 3.6],
    ];
    for (let i = 0; i < pts.length - 1; i++) s.limb(pts[i] as Vec3, pts[i + 1] as Vec3, 0.3 - i * 0.04, "team");
    s.barrel([0, 4.2, 3.6], [0, 4.1, 4.4], 0.2, "secondary");
    s.ornament([0, 2.0, -0.2], 0.8);
  }
};

const superUnit = (s: Style) => {
  if (s.blocky) {
    // Titan mech: big legs, torso, arm cannons
    s.mirrorX(() => {
      s.leg([1.4, 6.0, 0], [2.2, 0, 0.4], 1.6, 0.55, "dark");
      s.detail(1, () => s.slab([2.2, 0.35, 0.8], [1.6, 0.7, 2.8], "joint"));
      s.mass([2.9, 7.6, 0], [1.8, 1.6, 2.2], "team");
      s.barrel([3.1, 6.8, 0.6], [3.1, 6.6, 5.4], 0.45);
      s.detail(1, () => s.slab([3.0, 8.8, -0.4], [1.4, 0.9, 1.6], "teamDark"));
    });
    s.mass([0, 6.8, 0], [4.2, 2.6, 3.4], "team");
    s.mass([0, 8.4, 0.2], [2.8, 1.4, 2.4], "primary");
    s.slab([0, 9.4, 0.8], [1.2, 0.8, 1.2], "teamDark");
    s.detail(1, () => s.block([0, 9.45, 1.42], [0.9, 0.22, 0.05], "glass"));
    s.ornament([-1.0, 9.2, -0.8], 1.6);
  } else {
    // Leviathan: segmented serpent body with crystal spines and fins
    const n = s.lod >= 2 ? 4 : s.lod === 1 ? 6 : 8;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const z = 6 - t * 13;
      const x = Math.sin(t * Math.PI * 1.4) * 1.6;
      const r = 3.2 - Math.abs(t - 0.3) * 2.6;
      s.mass([x, 1.3 + r * 0.35, z], [r, r * 0.8, 2.6], i % 3 === 2 ? "primary" : "team");
      s.detail(i % 2 === 0 ? 2 : 1, () => s.spike([x, 1.3 + r * 0.7, z], [0, 1, -0.3], r * 0.75, r * 0.1, "crystal"));
    }
    s.ball([0, 2.2, 7.2], [2.4, 1.6, 2.4], "secondary");
    s.mirrorX(() => s.wing([2.6, 1.0, 3.0], [3.0, 0.3, 1.8], "primary", [0, -25, -10]));
    s.detail(1, () => s.mirrorX(() => s.spike([0.8, 2.6, 7.8], [0.4, 0.4, 1], 1.4, 0.2, "secondary")));
  }
};

// ---------------------------------------------------------------- roster (GDD "Units and factions")

export const UNITS: readonly UnitSpec[] = [
  {
    contentId: "vg_rifle_squad",
    name: "Rifle squad",
    faction: "vanguard",
    role: "starter-infantry",
    tier: 1,
    build: starterInfantry,
  },
  {
    contentId: "vg_rocket_team",
    name: "Rocket team",
    faction: "vanguard",
    role: "anti-vehicle-infantry",
    tier: 1,
    build: antiVehicleInfantry,
  },
  { contentId: "vg_dozer", name: "Dozer", faction: "vanguard", role: "terraformer", tier: 1, build: terraformer },
  { contentId: "vg_jeep", name: "Jeep", faction: "vanguard", role: "scout", tier: 1, build: scout },
  {
    contentId: "vg_hammer_tank",
    name: "Hammer tank",
    faction: "vanguard",
    role: "main-tank",
    tier: 2,
    build: mainTank,
  },
  { contentId: "vg_flak_walker", name: "Flak walker", faction: "vanguard", role: "anti-air", tier: 2, build: antiAir },
  { contentId: "vg_gunship", name: "Gunship", faction: "vanguard", role: "aircraft", tier: 2, build: aircraft },
  {
    contentId: "vg_mortar_crawler",
    name: "Mortar crawler",
    faction: "vanguard",
    role: "artillery",
    tier: 2,
    build: artillery,
  },
  { contentId: "vg_titan", name: "Titan mech", faction: "vanguard", role: "super", tier: 3, build: superUnit },
  {
    contentId: "vd_thorn_swarm",
    name: "Thorn swarm",
    faction: "verdant",
    role: "starter-infantry",
    tier: 1,
    build: starterInfantry,
  },
  {
    contentId: "vd_spitter",
    name: "Spitter",
    faction: "verdant",
    role: "anti-vehicle-infantry",
    tier: 1,
    build: antiVehicleInfantry,
  },
  {
    contentId: "vd_burrow_beetle",
    name: "Burrow Beetle",
    faction: "verdant",
    role: "terraformer",
    tier: 1,
    build: terraformer,
  },
  { contentId: "vd_skitter", name: "Skitter", faction: "verdant", role: "scout", tier: 1, build: scout },
  { contentId: "vd_carapace", name: "Carapace", faction: "verdant", role: "main-tank", tier: 2, build: mainTank },
  {
    contentId: "vd_spore_walker",
    name: "Spore tower walker",
    faction: "verdant",
    role: "anti-air",
    tier: 2,
    build: antiAir,
  },
  { contentId: "vd_glider", name: "Glider", faction: "verdant", role: "aircraft", tier: 2, build: aircraft },
  {
    contentId: "vd_acid_lobber",
    name: "Acid lobber",
    faction: "verdant",
    role: "artillery",
    tier: 2,
    build: artillery,
  },
  { contentId: "vd_leviathan", name: "Leviathan", faction: "verdant", role: "super", tier: 3, build: superUnit },
];

export function unitFileBase(u: UnitSpec): string {
  return `${u.faction}_${u.role}_t${u.tier}`;
}
