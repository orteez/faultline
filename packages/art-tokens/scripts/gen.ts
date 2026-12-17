// Writes generated/tokens.css and generated/tokens.json. Run: pnpm --filter @faultline/art-tokens gen
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toCssVariables, toJson } from "../src/emit.ts";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "generated");
writeFileSync(join(out, "tokens.css"), toCssVariables());
writeFileSync(join(out, "tokens.json"), toJson());
console.info(`art-tokens: wrote ${out}/tokens.{css,json}`);
