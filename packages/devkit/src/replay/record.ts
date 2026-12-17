import { CONTENT_VERSION } from "@faultline/content";
import { PROTOCOL_VERSION } from "@faultline/protocol";
import { HASH_INTERVAL_TICKS, SIM_VERSION } from "@faultline/sim";
import { newSim } from "../sim-adapter.ts";
import { GOLDEN_FORMAT, type ReplayConfig, type ReplayDoc } from "./format.ts";
import { runDoc } from "./run.ts";
import { resolveTurns, type Script } from "./script.ts";

export interface RecordOptions {
  seed?: number;
  ticks?: number;
  hashInterval?: number;
  name?: string;
}

export function currentVersions() {
  return { sim: SIM_VERSION, protocol: PROTOCOL_VERSION, content: CONTENT_VERSION };
}

/** Resolves a script into concrete commands and records checkpoint hashes. */
export function record(script: Script, o: RecordOptions = {}): ReplayDoc {
  const config: ReplayConfig = { width: 128, height: 128, players: 2, ...script.config };
  const seed = (o.seed ?? script.seed ?? 1) >>> 0;
  const ticks = o.ticks ?? script.ticks ?? 600;
  const fresh = newSim(seed, config);
  const doc: ReplayDoc = {
    format: GOLDEN_FORMAT,
    name: o.name ?? script.name ?? "replay",
    description: script.description ?? "",
    versions: currentVersions(),
    seed,
    mode: script.mode ?? (config.players === 2 ? "1v1" : `ffa${config.players}`),
    config,
    ticks,
    hashInterval: o.hashInterval ?? HASH_INTERVAL_TICKS,
    commands: resolveTurns(fresh, script.commands),
    checkpoints: [],
  };
  doc.checkpoints = runDoc(doc).checkpoints;
  return doc;
}
