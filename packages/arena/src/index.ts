/**
 * @faultline/arena — headless, deterministic, fast Faultline matches for agents and CI.
 * See README.md ("Simulating games fast") and docs/adr/0019-headless-arena-simulation.md.
 */
export * from "./aggregate.ts";
export * from "./batch.ts";
export * from "./bots/index.ts";
export { cli } from "./cli.ts";
export * from "./compare.ts";
export * from "./maps.ts";
export * from "./match.ts";
export * from "./overrides.ts";
export * from "./stats-math.ts";
export * from "./sweep.ts";
export * from "./view.ts";
