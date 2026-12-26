/**
 * The AI difficulty ladder: easy, normal, hard, brutal. One brain, four profiles
 * (profiles.ts). Deterministic, browser-safe functions of (BotView, BotContext) -> Command[].
 */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import { command } from "./army.ts";
import { attackTarget, type Bot, type BotContext, homeCell, newPlan } from "./common.ts";
import { earthworks } from "./earthworks.ts";
import { economy, updateIntel } from "./economy.ts";
import { dist2, survey } from "./forces.ts";
import { powers } from "./powers.ts";
import { BRUTAL, EASY, HARD, NORMAL, type Profile } from "./profiles.ts";

export const DIFFICULTY_NAMES = ["easy", "normal", "hard", "brutal"] as const;
export type Difficulty = (typeof DIFFICULTY_NAMES)[number];

/** Keeps a bot to its own pace however often the host calls it. */
function shouldThink(view: BotView, ctx: BotContext, interval: number): boolean {
  const last = ctx.mem.lastThink;
  if (typeof last === "number" && view.tick >= last && view.tick - last < interval) return false;
  ctx.mem.lastThink = view.tick;
  return true;
}

function play(view: BotView, ctx: BotContext, base: Profile): Command[] {
  // `params.profile` overrides single knobs, to measure what each one is worth.
  const tweaks = ctx.params.profile as Partial<Profile> | undefined;
  const profile = tweaks ? { ...base, ...tweaks } : base;
  if (!shouldThink(view, ctx, profile.think)) return [];
  const plan = newPlan(view);
  const { mine, theirs } = survey(view);
  const intel = updateIntel(ctx, theirs);
  const hubs = mine.filter((t) => t.kind === "hub");
  const underAttack = theirs.some((t) => t.def >= 0 && hubs.some((h) => dist2(h, t) <= 24 * 24));
  const army = mine.filter((t) => t.def >= 0 && t.kind !== "dozer");

  const home = homeCell(view);
  // Dozers are bought before the army, or production would leave nothing for them. The one every
  // player starts with gets to work once the opening is over.
  if (home && view.tick >= 20 * 60) earthworks(view, ctx, plan, profile.dozers, home, mine, theirs, army);
  const expander = economy(view, ctx, plan, profile, mine, intel, underAttack);
  command(view, ctx, plan, profile, mine, theirs, expander);

  const last = ctx.mem.lastPower;
  if (view.tick >= profile.powerFrom && (typeof last !== "number" || view.tick - last >= profile.powerEvery)) {
    if (powers(view, plan, army, mine, theirs, attackTarget(view))) ctx.mem.lastPower = view.tick;
  }
  return plan.cmds;
}

export const easy: Bot = (view, ctx) => play(view, ctx, EASY);
export const normal: Bot = (view, ctx) => play(view, ctx, NORMAL);
export const hard: Bot = (view, ctx) => play(view, ctx, HARD);
export const brutal: Bot = (view, ctx) => play(view, ctx, BRUTAL);
