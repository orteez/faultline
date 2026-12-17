/** Minimal argv parser: positionals, `--flag`, `--key value`, `--key=value`. No dependencies. */
export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positionals.push(a);
  }
  return { positionals, flags };
}

export class UsageError extends Error {
  override name = "UsageError";
}

export function flagStr(args: ParsedArgs, key: string): string | undefined {
  const v = args.flags[key];
  if (v === undefined) return undefined;
  if (v === true) throw new UsageError(`--${key} needs a value`);
  return v;
}

export function flagInt(args: ParsedArgs, key: string, fallback: number): number {
  const v = flagStr(args, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new UsageError(`--${key} must be an integer, got "${v}"`);
  return n;
}

export function flagBool(args: ParsedArgs, key: string): boolean {
  return args.flags[key] !== undefined && args.flags[key] !== "false";
}
