/**
 * Browser-safe entrypoint for arena bots and `BotView` (zero `node:` imports).
 * Used by the client's sim worker to run deterministic skirmish AI locally.
 */
export { BotView } from "../view.ts";
export {
  BOT_NAMES,
  BOTS,
  type Bot,
  type BotContext,
  type BotParams,
  DIFFICULTY_NAMES,
  type Difficulty,
  getBot,
} from "./index.ts";
