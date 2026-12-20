import { boom } from "./boom.ts";
import type { Bot } from "./common.ts";
import { brutal, easy, hard, normal } from "./difficulty.ts";
import { random } from "./random.ts";
import { rush } from "./rush.ts";
import { scripted } from "./scripted.ts";
import { terraformer } from "./terraformer.ts";
import { turtle } from "./turtle.ts";

export * from "./common.ts";
export { DIFFICULTY_NAMES, type Difficulty } from "./difficulty.ts";
export { parseScript, type Script, type ScriptStep } from "./scripted.ts";

/** Registered bots by name. Add a bot here to make it available to specs and the CLI. */
export const BOTS: Readonly<Record<string, Bot>> = {
  rush,
  boom,
  turtle,
  terraformer,
  random,
  scripted,
  easy,
  normal,
  hard,
  brutal,
};
export const BOT_NAMES: readonly string[] = Object.keys(BOTS);

export function getBot(name: string): Bot {
  const b = BOTS[name];
  if (!b) throw new Error(`unknown bot "${name}" (have ${BOT_NAMES.join(", ")})`);
  return b;
}
