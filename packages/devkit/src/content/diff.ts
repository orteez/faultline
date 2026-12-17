import type { ContentModule } from "./load.ts";

export interface ContentChange {
  table: string;
  id: string;
  kind: "added" | "removed" | "changed";
  /** For "changed": field path → [old, new] (JSON-encoded leaves). */
  fields: [path: string, before: string, after: string][];
}

export interface ContentDiff {
  versionBefore: number;
  versionAfter: number;
  versionChanged: boolean;
  changes: ContentChange[];
}

/** Flattens a JSON-like value into `path → JSON leaf` (object keys sorted; arrays by index). */
export function flatten(v: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(v)) {
    if (v.length === 0) out.set(prefix, "[]");
    v.forEach((x, i) => {
      flatten(x, `${prefix}[${i}]`, out);
    });
  } else if (v !== null && typeof v === "object") {
    const keys = Object.keys(v).sort();
    if (keys.length === 0) out.set(prefix, "{}");
    for (const k of keys) flatten((v as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (v !== undefined) out.set(prefix, JSON.stringify(v));
  return out;
}

function diffRecords(table: string, before: Record<string, unknown>, after: Record<string, unknown>): ContentChange[] {
  const out: ContentChange[] = [];
  const ids = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const id of ids) {
    const a = before[id];
    const b = after[id];
    if (a === undefined) out.push({ table, id, kind: "added", fields: [] });
    else if (b === undefined) out.push({ table, id, kind: "removed", fields: [] });
    else {
      const fa = flatten(a);
      const fb = flatten(b);
      const fields: ContentChange["fields"] = [];
      for (const p of [...new Set([...fa.keys(), ...fb.keys()])].sort()) {
        const x = fa.get(p) ?? "—";
        const y = fb.get(p) ?? "—";
        if (x !== y) fields.push([p || "(value)", x, y]);
      }
      if (fields.length) out.push({ table, id, kind: "changed", fields });
    }
  }
  return out;
}

const byId = <T extends { id: string }>(xs: readonly T[]) => Object.fromEntries(xs.map((x) => [x.id, x]));

export function diffContent(before: ContentModule, after: ContentModule): ContentDiff {
  const changes = [
    ...diffRecords("leaders", byId(before.LEADERS), byId(after.LEADERS)),
    ...diffRecords("powers", byId(before.POWERS), byId(after.POWERS)),
    ...diffRecords("units", byId(before.UNITS), byId(after.UNITS)),
    ...diffRecords("buildings", byId(before.BUILDINGS), byId(after.BUILDINGS)),
    ...diffRecords("disasters", byId(before.DISASTERS), byId(after.DISASTERS)),
    ...diffRecords("rules", { RULES: before.RULES }, { RULES: after.RULES }),
    ...diffRecords("damageMatrix", { DAMAGE_MATRIX: before.DAMAGE_MATRIX }, { DAMAGE_MATRIX: after.DAMAGE_MATRIX }),
  ];
  return {
    versionBefore: before.CONTENT_VERSION,
    versionAfter: after.CONTENT_VERSION,
    versionChanged: before.CONTENT_VERSION !== after.CONTENT_VERSION,
    changes,
  };
}

export const hex = (n: number) => `0x${(n >>> 0).toString(16).padStart(8, "0")}`;

export function renderDiff(d: ContentDiff, md: boolean, refLabel: string): string {
  const lines: string[] = [];
  const v = `CONTENT_VERSION ${hex(d.versionBefore)} → ${hex(d.versionAfter)} (${d.versionChanged ? "CHANGED" : "unchanged"})`;
  lines.push(md ? `## Content diff vs \`${refLabel}\`\n\n${v}\n` : `Content diff vs ${refLabel}\n${v}`);
  if (d.changes.length === 0) {
    lines.push(md ? "_No content data changes._" : "No content data changes.");
    return lines.join("\n");
  }
  if (md) {
    lines.push("| table | id | change | field | before | after |", "|---|---|---|---|---|---|");
    for (const c of d.changes) {
      if (c.kind !== "changed") lines.push(`| ${c.table} | ${c.id} | ${c.kind} | | | |`);
      for (const [p, a, b] of c.fields) lines.push(`| ${c.table} | ${c.id} | changed | \`${p}\` | ${a} | ${b} |`);
    }
  } else {
    for (const c of d.changes) {
      if (c.kind === "added") lines.push(`  + ${c.table}/${c.id}`);
      else if (c.kind === "removed") lines.push(`  - ${c.table}/${c.id}`);
      else {
        lines.push(`  ~ ${c.table}/${c.id}`);
        for (const [p, a, b] of c.fields) lines.push(`      ${p}: ${a} → ${b}`);
      }
    }
  }
  return lines.join("\n");
}
