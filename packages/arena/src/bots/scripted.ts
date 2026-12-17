/**
 * scripted: executes a JSON build order step by step, then hands over to another bot.
 *
 *   { "steps": [ { "build": "barracks" }, { "train": "starterInfantry", "count": 4 },
 *                { "build": "extractor" }, { "upgrade": true }, { "waitTicks": 200 },
 *                { "attack": true } ],
 *     "after": "rush" }
 *
 * A step blocks until it succeeds (e.g. until affordable). `train` accepts a unit id or a
 * role (resolved for the bot's faction). Pass as botParams: { script: {...} } or
 * { script: [...steps] }, or a path via the CLI (`--bots scripted:path.json`). Without a
 * script it plays DEFAULT_SCRIPT.
 */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import { boom } from "./boom.ts";
import {
  attackTarget,
  type Bot,
  type BotContext,
  castPowers,
  newPlan,
  type Plan,
  sendArmy,
  terraform,
  tryBuild,
  tryExpand,
  tryTrain,
  tryUpgrade,
} from "./common.ts";
import { rush } from "./rush.ts";
import { terraformer } from "./terraformer.ts";
import { turtle } from "./turtle.ts";

export interface ScriptStep {
  build?: string;
  train?: string;
  count?: number;
  upgrade?: boolean;
  expand?: boolean;
  attack?: boolean;
  waitTicks?: number;
  untilTick?: number;
  terraform?: { x: number; y: number; delta: number };
  power?: number;
}

export interface Script {
  steps: ScriptStep[];
  /** Bot that takes over once the steps are done (default rush). */
  after?: "rush" | "boom" | "turtle" | "terraformer" | "idle";
}

const FALLBACK: Record<string, Bot> = { rush, boom, turtle, terraformer, idle: () => [] };

export function parseScript(raw: unknown): Script {
  if (Array.isArray(raw)) return { steps: raw as ScriptStep[] };
  if (raw && typeof raw === "object" && Array.isArray((raw as Script).steps)) return raw as Script;
  throw new Error("scripted bot needs params.script = { steps: [...] } or an array of steps");
}

function runStep(view: BotView, plan: Plan, ctx: BotContext, s: ScriptStep): boolean {
  const mem = ctx.mem;
  if (s.build) return tryBuild(view, plan, s.build);
  if (s.train) {
    const u = view.unitIndex(s.train);
    if (u < 0) return true; // unknown for this faction: skip
    const left = (mem.trainLeft as number | undefined) ?? s.count ?? 1;
    if (tryTrain(view, plan, u, 5)) {
      if (left <= 1) {
        mem.trainLeft = undefined;
        return true;
      }
      mem.trainLeft = left - 1;
    }
    return false;
  }
  if (s.upgrade) return view.tier >= 3 || tryUpgrade(view, plan);
  if (s.expand) return tryExpand(view, plan, view.myArmy().slice(0, 1));
  if (s.attack) {
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, view.myArmy(), t);
    return true;
  }
  if (s.waitTicks !== undefined) {
    const until = (mem.waitUntil as number | undefined) ?? view.tick + s.waitTicks;
    mem.waitUntil = until;
    if (view.tick < until) return false;
    mem.waitUntil = undefined;
    return true;
  }
  if (s.untilTick !== undefined) return view.tick >= s.untilTick;
  if (s.terraform) {
    const d = view.myDozers().find((id) => view.isIdle(id));
    if (d === undefined) return false;
    terraform(view, plan, d, s.terraform.x, s.terraform.y, s.terraform.delta);
    return true;
  }
  if (s.power !== undefined) {
    if (!view.powerReady(s.power)) return false;
    castPowers(view, plan);
    return true;
  }
  return true;
}

/** Used when no `params.script` is given: a greedy economy opener, then the boom bot. */
export const DEFAULT_SCRIPT: Script = {
  // Leaves a socket free so the boom bot can add its foundry afterwards.
  steps: [
    { build: "extractor" },
    { build: "extractor" },
    { build: "reactor" },
    { build: "reactor" },
    { upgrade: true },
  ],
  after: "boom",
};

export function scripted(view: BotView, ctx: BotContext): Command[] {
  const script =
    (ctx.mem.script as Script | undefined) ??
    (ctx.params.script === undefined ? DEFAULT_SCRIPT : parseScript(ctx.params.script));
  ctx.mem.script = script;
  let i = (ctx.mem.step as number | undefined) ?? 0;
  if (i >= script.steps.length) return (FALLBACK[script.after ?? "rush"] ?? rush)(view, ctx);
  const plan = newPlan(view);
  // Several instant steps may complete in one think; stop at the first blocking one.
  for (let guard = 0; guard < 8 && i < script.steps.length; guard++) {
    const step = script.steps[i];
    if (!runStep(view, plan, ctx, step)) break;
    i++;
    // The view does not see this think's own builds yet (same free socket): one build per think.
    if (step.build || step.upgrade || step.expand) break;
  }
  ctx.mem.step = i;
  return plan.cmds;
}
