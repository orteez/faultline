/**
 * Vite worker entry: registers deterministic skirmish AI bots from `@faultline/arena/bots`
 * before loading the sim worker host from `@faultline/sim/worker`.
 */
import { type BotContext, BotView, getBot } from "@faultline/arena/bots";
import { mix32, Rng } from "@faultline/fixed";
import { registerBotFactory } from "@faultline/sim/worker";

registerBotFactory((slot, botName, seed) => {
  const bot = getBot(botName);
  const ctx: BotContext = {
    rng: new Rng(mix32((seed >>> 0) ^ Math.imul(slot + 1, 0x9e3779b9))),
    params: {},
    mem: {},
  };
  return (sim) => bot(new BotView(sim, slot), ctx);
});
