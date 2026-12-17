/**
 * The ONLY place devkit constructs a `Sim`. When the sim's constructor contract changes
 * (e.g. SIM_VERSION 2's `{ seed, content, map?, players }`), adapt it here and nowhere else.
 */
import { Sim } from "@faultline/sim";
import type { ReplayConfig } from "./replay/format.ts";

export function newSim(seed: number, config: ReplayConfig): Sim {
  return new Sim({ seed: seed >>> 0, ...config });
}
