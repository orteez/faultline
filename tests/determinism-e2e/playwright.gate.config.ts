/**
 * The desync gate (ROADMAP v0.3): many matches across Chromium, Firefox and WebKit against the real relay and api.
 * Run by hand, not in CI: `pnpm --filter @faultline/determinism-e2e test:desync-gate`.
 */
import { defineConfig } from "@playwright/test";
import relay from "./playwright.relay.config.ts";

// Spread, not `defineConfig(relay, …)`, which would add to the relay suite's projects instead of replacing them.
export default defineConfig({
  ...relay,
  testDir: "./gate",
  outputDir: "./test-results/desync-gate",
  fullyParallel: true,
  workers: Number(process.env.GATE_WORKERS || 3),
  projects: [{ name: "gate" }],
});
