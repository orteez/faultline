/**
 * Starter map presets. `faultline-map build-starters` regenerates maps/ from these, so the
 * shipped .fmap files are reproducible from (generator version, preset). A test asserts each
 * preset still validates with zero errors and fairness ≥ 0.95.
 */
import type { GenerateOptions } from "./generate.ts";
import type { DisasterId } from "./types.ts";

export interface StarterPreset extends GenerateOptions {
  meta: {
    id: string;
    name: string;
    description: string;
    author: string;
    tags: string[];
    disasterPool: DisasterId[];
  };
}

export const STARTER_MAPS: readonly StarterPreset[] = [
  {
    seed: 1101,
    width: 128,
    height: 128,
    biome: "canyon",
    players: 2,
    symmetry: "mirror-diag",
    meta: {
      id: "sunlit-canyon",
      name: "Sunlit Canyon",
      description:
        "1v1. A river canyon splits two sunlit plateaus; one causeway, mesas to claim. Floods and quakes reshape the riverbed.",
      author: "Faultline",
      tags: ["ranked", "1v1", "starter"],
      disasterPool: ["flash_flood", "earthquake"],
    },
  },
  {
    seed: 2202,
    width: 160,
    height: 128,
    biome: "crystal-marsh",
    players: 2,
    symmetry: "rot-180",
    meta: {
      id: "crystal-marsh",
      name: "Crystal Marsh",
      description:
        "1v1. Twilight wetland of pools and crystal deposits; mine crystal for Supply, dodge meteors and storms.",
      author: "Faultline",
      tags: ["ranked", "1v1", "starter"],
      disasterPool: ["flash_flood", "meteor_shower", "storm"],
    },
  },
  {
    seed: 3303,
    width: 192,
    height: 192,
    biome: "snow-ridge",
    players: 4,
    symmetry: "rot-180",
    meta: {
      id: "snow-ridge",
      name: "Snow Ridge",
      description: "2v2. Ridge lines with narrow passes; hold the high ground and cut the passes.",
      author: "Faultline",
      tags: ["ranked", "2v2", "starter"],
      disasterPool: ["storm", "earthquake"],
    },
  },
  {
    seed: 4404,
    width: 256,
    height: 192,
    biome: "overgrown-city",
    players: 6,
    symmetry: "mirror-x",
    meta: {
      id: "overgrown-city",
      name: "Overgrown City",
      description:
        "3v3. A ruined city split by a canal; streets are lanes, overgrown blocks are cover. Quakes and meteors open new routes.",
      author: "Faultline",
      tags: ["ranked", "3v3", "starter"],
      disasterPool: ["earthquake", "meteor_shower"],
    },
  },
];
