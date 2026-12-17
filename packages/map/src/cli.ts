#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
/**
 * faultline-map: command-line tools for FMAP maps.
 *
 *   generate --biome canyon --players 2 --seed 42 --size 128x128 --symmetry mirror-x --out m.fmap
 *            [--roughness 0..100] [--water 0..100] [--id x] [--name "X"]   (.fmap or .json by extension)
 *   validate <file>                    issues; exit 1 if any error
 *   info <file>                        meta, size, hash, object counts, fairness
 *   preview <file> --out x.png [--scale 2]
 *   convert <in> <out>                 .fmap ⇄ .json
 *   build-starters [--out maps]        regenerate the starter maps (+ previews, index.json)
 *
 * Run: `pnpm --filter @faultline/map map <command> ...` (Node ≥ 22.6 type stripping).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  BIOMES,
  type Biome,
  decodeMap,
  encodeMap,
  encodePng,
  type FaultlineMap,
  fairness,
  generateMap,
  isMapValid,
  type MapIssue,
  mapFromJSON,
  mapHashHex,
  mapToJSON,
  renderPreview,
  STARTER_MAPS,
  SYMMETRIES,
  type Symmetry,
  validateMap,
} from "./index.ts";

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
}

const defaultIO: CliIO = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
};

interface Args {
  positional: string[];
  flags: Record<string, string>;
}

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = "true";
    } else positional.push(a);
  }
  return { positional, flags };
}

export function readMapFile(path: string): FaultlineMap {
  const data = readFileSync(path);
  if (path.endsWith(".json")) return mapFromJSON(data.toString("utf8"));
  return decodeMap(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

export function writeMapFile(path: string, m: FaultlineMap): void {
  mkdirSync(dirname(path), { recursive: true });
  if (path.endsWith(".json")) writeFileSync(path, mapToJSON(m));
  else writeFileSync(path, encodeMap(m));
}

export function writePreview(path: string, m: FaultlineMap, scale = 2): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    encodePng(renderPreview(m, scale), (raw) => new Uint8Array(deflateSync(raw, { level: 9 }))),
  );
}

function formatIssue(i: MapIssue): string {
  const where = i.at ? ` @(${i.at.x},${i.at.y})` : "";
  const obj = i.objectId ? ` [${i.objectId}]` : "";
  return `${i.severity.toUpperCase().padEnd(7)} ${i.code}${where}${obj}: ${i.message}`;
}

function intFlag(flags: Record<string, string>, name: string, fallback?: number): number {
  const v = flags[name];
  if (v === undefined) {
    if (fallback === undefined) throw new Error(`missing --${name}`);
    return fallback;
  }
  if (!/^-?\d+$/.test(v)) throw new Error(`--${name} must be an integer (got "${v}")`);
  return Number(v);
}

const USAGE = `usage: faultline-map <generate|validate|info|preview|convert|build-starters> ...
  generate --biome <${BIOMES.join("|")}> --players <2|4|6> --seed <n> --size <WxH> --symmetry <${SYMMETRIES.join("|")}> --out <file.fmap|file.json>
  validate <file>
  info <file>
  preview <file> --out <x.png> [--scale 2]
  convert <in> <out>
  build-starters [--out maps]`;

/** Runs the CLI; returns the process exit code. */
export function main(argv: readonly string[], io: CliIO = defaultIO): number {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  try {
    switch (cmd) {
      case "generate": {
        const biome = flags.biome as Biome;
        if (!BIOMES.includes(biome)) throw new Error(`--biome must be one of ${BIOMES.join(", ")}`);
        const players = intFlag(flags, "players", 2);
        if (players !== 2 && players !== 4 && players !== 6) throw new Error("--players must be 2, 4 or 6");
        const size = (flags.size ?? "128x128").split("x").map(Number);
        const symmetry = (flags.symmetry ?? "rot-180") as Symmetry;
        if (!SYMMETRIES.includes(symmetry)) throw new Error(`--symmetry must be one of ${SYMMETRIES.join(", ")}`);
        const out = flags.out;
        if (!out) throw new Error("missing --out");
        const meta: Record<string, string> = {};
        if (flags.id) meta.id = flags.id;
        if (flags.name) meta.name = flags.name;
        const m = generateMap({
          seed: intFlag(flags, "seed", 1),
          width: size[0],
          height: size[1] ?? size[0],
          biome,
          players,
          symmetry,
          roughness: intFlag(flags, "roughness", 50),
          water: intFlag(flags, "water", 50),
          meta,
        });
        writeMapFile(out, m);
        const issues = validateMap(m);
        io.out(`wrote ${out} (${m.width}x${m.height}, hash ${mapHashHex(m)}, fairness ${fairness(m).score})`);
        for (const i of issues) io.out(formatIssue(i));
        return isMapValid(issues) ? 0 : 1;
      }
      case "validate": {
        const file = positional[1];
        if (!file) throw new Error("validate: missing <file>");
        const issues = validateMap(readMapFile(file));
        for (const i of issues) io.out(formatIssue(i));
        const errors = issues.filter((i) => i.severity === "error").length;
        io.out(`${file}: ${errors} error(s), ${issues.length - errors} warning(s)`);
        return errors === 0 ? 0 : 1;
      }
      case "info": {
        const file = positional[1];
        if (!file) throw new Error("info: missing <file>");
        const m = readMapFile(file);
        const counts: Record<string, number> = {};
        for (const o of m.objects) counts[o.kind] = (counts[o.kind] ?? 0) + 1;
        const f = fairness(m);
        io.out(`${m.meta.name} (${m.meta.id}) by ${m.meta.author}`);
        io.out(`  ${m.meta.description}`);
        io.out(
          `  size ${m.width}x${m.height}  biome ${m.meta.biome}  players ${m.meta.players}  teams ${m.meta.teams}  symmetry ${m.meta.symmetry}`,
        );
        io.out(`  disasters ${m.meta.disasterPool.join(", ") || "-"}  tags ${m.meta.tags.join(", ") || "-"}`);
        io.out(`  hash ${mapHashHex(m)}  .fmap ${encodeMap(m).length} B`);
        io.out(
          `  objects ${Object.entries(counts)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")}`,
        );
        io.out(`  fairness ${f.score}`);
        for (const s of f.perSlot) {
          io.out(
            `    slot ${s.slot}: pathToEnemy ${s.pathToEnemy}  supply40 ${s.nearbySupply}  highGround ${s.nearbyHighGround}  expansions60 ${s.expansionsWithin60}`,
          );
        }
        return 0;
      }
      case "preview": {
        const file = positional[1];
        const out = flags.out;
        if (!file || !out) throw new Error("preview: usage preview <file> --out x.png");
        writePreview(out, readMapFile(file), intFlag(flags, "scale", 2));
        io.out(`wrote ${out}`);
        return 0;
      }
      case "convert": {
        const [, from, to] = positional;
        if (!from || !to) throw new Error("convert: usage convert <in> <out>");
        writeMapFile(to, readMapFile(from));
        io.out(`wrote ${to}`);
        return 0;
      }
      case "build-starters": {
        const dir = flags.out ?? "maps";
        const index: {
          id: string;
          name: string;
          players: number;
          size: string;
          biome: string;
          file: string;
          json: string;
          preview: string;
          hash: string;
        }[] = [];
        let ok = true;
        for (const preset of STARTER_MAPS) {
          const m = generateMap(preset);
          const issues = validateMap(m);
          const f = fairness(m);
          const errors = issues.filter((i) => i.severity === "error");
          if (errors.length > 0 || f.score < 0.95) ok = false;
          const id = m.meta.id;
          writeMapFile(join(dir, `${id}.fmap`), m);
          writeMapFile(join(dir, `${id}.json`), m);
          writePreview(join(dir, "previews", `${id}.png`), m, m.width <= 160 ? 4 : 3);
          index.push({
            id,
            name: m.meta.name,
            players: m.meta.players,
            size: `${m.width}x${m.height}`,
            biome: m.meta.biome,
            file: `${id}.fmap`,
            json: `${id}.json`,
            preview: `previews/${id}.png`,
            hash: mapHashHex(m),
          });
          io.out(
            `${id}: ${errors.length} error(s), ${issues.length - errors.length} warning(s), fairness ${f.score}, hash ${mapHashHex(m)}`,
          );
          for (const i of issues) io.out(`  ${formatIssue(i)}`);
        }
        writeFileSync(join(dir, "index.json"), `${JSON.stringify({ format: 1, maps: index }, null, 2)}\n`);
        io.out(`wrote ${join(dir, "index.json")}`);
        return ok ? 0 : 1;
      }
      default:
        io.err(USAGE);
        return cmd ? 2 : 0;
    }
  } catch (e) {
    io.err(`${basename(process.argv[1] ?? "faultline-map")}: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/cli.ts")) {
  process.exitCode = main(process.argv.slice(2));
}
