/**
 * adr-lint (ADR-0001, "Verification"): checks file names, numbering, header fields, required
 * sections, agreement with the README index, and that relative links resolve.
 *
 * Usage:
 *   node scripts/check-adrs.ts [adr-dir]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const adrDir = resolve(process.argv[2] ?? join(import.meta.dirname, "../docs/adr"));

const FILE_NAME = /^(\d{4})-[a-z0-9-]+\.md$/;
const TEMPLATE = "0000";
const SECTIONS = ["Context", "Decision", "Alternatives considered", "Consequences", "Verification", "Revisit when"];
const STATUS = /^(Proposed|Accepted|Rejected|Deprecated|Superseded by \[?ADR-\d{4}\]?(\([^)]+\))?)$/;
const INDEX_ROW = /^\|\s*\[(\d{4})\]\(([^)]+)\)\s*\|[^|]*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/;

const errors: string[] = [];
const fail = (file: string, message: string) => errors.push(`${file}: ${message}`);

/** Drops fenced blocks and inline code, so examples inside them are not treated as headings or links. */
const stripCode = (text: string) => text.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");

/** `[ADR-0004](x.md)` and `ADR-0004` compare equal. */
const plainStatus = (status: string) => status.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();

function checkLinks(file: string, text: string): void {
  for (const [, target] of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue; // external URL or same-page anchor
    const path = decodeURIComponent(target.split("#")[0]);
    if (!existsSync(resolve(dirname(join(adrDir, file)), path))) fail(file, `broken relative link: ${target}`);
  }
}

const index = new Map<string, { target: string; status: string; date: string }>();
const readme = readFileSync(join(adrDir, "README.md"), "utf8");
checkLinks("README.md", stripCode(readme));
for (const line of readme.split("\n")) {
  const row = INDEX_ROW.exec(line);
  if (!row) continue;
  const [, num, target, status, date] = row;
  if (index.has(num)) fail("README.md", `number ${num} is listed twice`);
  index.set(num, { target, status, date });
}

const numbers = new Map<string, string>();
for (const file of readdirSync(adrDir).sort()) {
  if (file === "README.md" || !file.endsWith(".md")) continue;
  const num = FILE_NAME.exec(file)?.[1];
  if (!num) {
    fail(file, `file name must match ${FILE_NAME.source}`);
    continue;
  }
  const other = numbers.get(num);
  if (other) fail(file, `number ${num} is already used by ${other}`);
  numbers.set(num, file);

  const text = stripCode(readFileSync(join(adrDir, file), "utf8"));
  const entry = index.get(num);
  if (!entry) fail(file, "missing from the README index");
  else if (entry.target !== file) fail(file, `README index row ${num} links to ${entry.target}`);

  const headings = new Set([...text.matchAll(/^## +(.+?)\s*$/gm)].map((m) => m[1]));
  for (const s of SECTIONS) if (!headings.has(s)) fail(file, `missing section "## ${s}"`);

  if (num === TEMPLATE) continue; // placeholders, not a real header or real links
  checkLinks(file, text);
  if (!new RegExp(`^# ADR-${num}: \\S`).test(text)) fail(file, `title must be "# ADR-${num}: <title>"`);

  const header = text.split(/^## /m)[0];
  const field = (name: string) => new RegExp(`^- \\*\\*${name}:\\*\\* *(.*)$`, "m").exec(header)?.[1].trim();
  const status = field("Status");
  const date = field("Date");
  if (!status) fail(file, 'missing header field "- **Status:**"');
  else if (!STATUS.test(status)) fail(file, `status "${status}" is not an allowed value`);
  else if (entry && plainStatus(entry.status) !== plainStatus(status))
    fail(file, `status "${plainStatus(status)}" does not match the README index ("${plainStatus(entry.status)}")`);
  if (!date) fail(file, 'missing header field "- **Date:**"');
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(file, `date "${date}" must be YYYY-MM-DD`);
  else if (entry && entry.date !== date) fail(file, `date ${date} does not match the README index (${entry.date})`);
}

for (const [num, { target }] of index) {
  if (!numbers.has(num)) fail("README.md", `index row ${num} (${target}) has no file`);
}

if (errors.length > 0) {
  console.error(`adr-lint (ADR-0001) failed with ${errors.length} problem(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exitCode = 1;
} else {
  console.info(`adr-lint: ${numbers.size} files OK`);
}
