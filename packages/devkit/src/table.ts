/** Tabular output in three flavours: aligned text (terminal), GitHub markdown, RFC-4180 CSV. */
export type Cell = string | number | boolean | undefined | null;
export type TableFormat = "text" | "md" | "csv" | "json";

export interface Table {
  title?: string;
  columns: string[];
  rows: Cell[][];
}

const str = (c: Cell): string => (c === undefined || c === null ? "" : String(c));

export function renderTable(t: Table, format: TableFormat): string {
  switch (format) {
    case "json":
      return JSON.stringify(
        t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i] ?? null]))),
        null,
        2,
      );
    case "csv": {
      const esc = (c: Cell) => {
        const s = str(c);
        return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      return [t.columns.map(esc).join(","), ...t.rows.map((r) => r.map(esc).join(","))].join("\n");
    }
    case "md": {
      const esc = (c: Cell) => str(c).replaceAll("|", "\\|").replaceAll("\n", " ");
      const num = t.columns.map((_, i) => t.rows.length > 0 && t.rows.every((r) => typeof r[i] === "number"));
      const lines = [
        `| ${t.columns.join(" | ")} |`,
        `|${num.map((n) => (n ? "---:" : "---")).join("|")}|`,
        ...t.rows.map((r) => `| ${t.columns.map((_, i) => esc(r[i])).join(" | ")} |`),
      ];
      return (t.title ? `### ${t.title}\n\n` : "") + lines.join("\n");
    }
    default: {
      const widths = t.columns.map((c, i) => Math.max(c.length, ...t.rows.map((r) => str(r[i]).length)));
      const fmt = (r: Cell[]) =>
        r
          .map((c, i) => (typeof c === "number" ? str(c).padStart(widths[i]) : str(c).padEnd(widths[i])))
          .join("  ")
          .trimEnd();
      const out = [fmt(t.columns), widths.map((w) => "-".repeat(w)).join("  "), ...t.rows.map(fmt)];
      return (t.title ? `${t.title}\n` : "") + out.join("\n");
    }
  }
}

export function formatFromFlags(flags: Record<string, string | true>): TableFormat {
  if (flags.md) return "md";
  if (flags.csv) return "csv";
  if (flags.json) return "json";
  return "text";
}

/** Rounds to `dp` decimals for display only (devkit output, never sim input). */
export function round(n: number, dp = 2): number {
  const k = 10 ** dp;
  return Math.round(n * k) / k;
}
