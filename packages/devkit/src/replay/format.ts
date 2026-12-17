/**
 * Golden replay / JSON replay format (WORKSTREAMS §5 "Golden replay" contract):
 *   { versions:{sim,protocol,content}, seed, mode, config, ticks, hashInterval,
 *     commands: Turn[], checkpoints: {tick,hash}[] }
 * A checkpoint `{tick, hash}` is `sim.stateHash()` after `tick` ticks have run (tick 0 = freshly created).
 */
import type { Command } from "@faultline/protocol";

export const GOLDEN_FORMAT = "faultline-golden@1";

export interface ReplayConfig {
  width: number;
  height: number;
  players: number;
  startingSupply?: number;
  chargeTerraform?: boolean;
}

export interface Turn {
  tick: number;
  commands: Command[];
}

export interface Checkpoint {
  tick: number;
  hash: number;
}

export interface Versions {
  sim: number;
  protocol: number;
  content: number;
}

export interface ReplayDoc {
  format: typeof GOLDEN_FORMAT;
  name: string;
  description: string;
  versions: Versions;
  seed: number;
  mode: string;
  config: ReplayConfig;
  ticks: number;
  hashInterval: number;
  commands: Turn[];
  checkpoints: Checkpoint[];
}

export class ReplayFormatError extends Error {
  override name = "ReplayFormatError";
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Parses and sanity-checks a JSON replay (accepts `turns` as an alias of `commands`). */
export function parseReplayDoc(raw: unknown, source = "replay"): ReplayDoc {
  if (!raw || typeof raw !== "object") throw new ReplayFormatError(`${source}: not a JSON object`);
  const r = raw as Record<string, unknown>;
  const commands = (r.commands ?? r.turns ?? []) as Turn[];
  if (!isInt(r.seed)) throw new ReplayFormatError(`${source}: "seed" must be an integer`);
  if (!Array.isArray(commands)) throw new ReplayFormatError(`${source}: "commands" must be an array of turns`);
  let last = -1;
  for (const t of commands) {
    if (!isInt(t.tick) || t.tick < 0) throw new ReplayFormatError(`${source}: turn tick must be a non-negative int`);
    if (t.tick < last) throw new ReplayFormatError(`${source}: turns must be sorted by tick (${t.tick} after ${last})`);
    if (!Array.isArray(t.commands)) throw new ReplayFormatError(`${source}: turn ${t.tick} has no commands array`);
    last = t.tick;
  }
  const cfg = (r.config ?? {}) as Partial<ReplayConfig>;
  const checkpoints = (r.checkpoints ?? []) as Checkpoint[];
  const ticks = isInt(r.ticks) ? r.ticks : Math.max(0, last + 1, ...checkpoints.map((c) => c.tick));
  return {
    format: GOLDEN_FORMAT,
    name: typeof r.name === "string" ? r.name : source,
    description: typeof r.description === "string" ? r.description : "",
    versions: (r.versions as Versions) ?? { sim: 0, protocol: 0, content: 0 },
    seed: r.seed >>> 0,
    mode: typeof r.mode === "string" ? r.mode : "1v1",
    config: { width: cfg.width ?? 128, height: cfg.height ?? 128, players: cfg.players ?? 2, ...cfg },
    ticks,
    hashInterval: isInt(r.hashInterval) && r.hashInterval > 0 ? r.hashInterval : 50,
    commands,
    checkpoints,
  };
}

/** Stable, diff-friendly JSON: one turn per line, so golden updates review well. */
export function stringifyReplayDoc(doc: ReplayDoc): string {
  const head = { ...doc, commands: undefined, checkpoints: undefined };
  const lines = JSON.stringify(head, null, 2).split("\n");
  lines.pop(); // closing brace
  const body = [
    `  "commands": [`,
    doc.commands.map((t) => `    ${JSON.stringify(t)}`).join(",\n"),
    "  ],",
    `  "checkpoints": [`,
    doc.checkpoints.map((c) => `    ${JSON.stringify(c)}`).join(",\n"),
    "  ]",
  ];
  const head2 = lines.join("\n");
  return `${head2.endsWith("{") ? head2 : `${head2},`}\n${body.join("\n")}\n}\n`;
}
