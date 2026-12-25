/**
 * Browsers against the real Go relay and api, with real Ed25519 match tickets (arch review v0.4, step 1).
 * Separate from `playwright.config.ts` so that the determinism job needs no Go toolchain.
 */
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { API_URL, CLIENT_URL, RELAY_HTTP_URL } from "./real-relay/env.ts";

const clientDir = resolve(import.meta.dirname, "../../apps/client");

export default defineConfig({
  testDir: "./real-relay",
  outputDir: "./test-results/real-relay",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Matches run in real time at 20 Hz: the longest test plays about 2,200 ticks in four browsers.
  timeout: 360_000,
  expect: { timeout: 30_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]] : "list",
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // Headless Firefox has no WebGL2 on a machine without a GPU, so CI runs it headed on a virtual display.
    { name: "firefox", use: { ...devices["Desktop Firefox"], headless: !process.env.FIREFOX_HEADED } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  // Never reuse a server: a leftover one has other keys, or none.
  webServer: [
    {
      command: "node real-relay/serve.ts api",
      cwd: import.meta.dirname,
      url: `${API_URL}/healthz`,
      reuseExistingServer: false,
      timeout: 240_000,
      stdout: "ignore",
    },
    {
      command: "node real-relay/serve.ts relay",
      cwd: import.meta.dirname,
      url: `${RELAY_HTTP_URL}/healthz`,
      reuseExistingServer: false,
      timeout: 240_000,
      stdout: "ignore",
    },
    {
      // A production build: the dev server may reload the page while it pre-bundles dependencies.
      // No lock: `parallel.ts` runs several of these at once, each with an output folder of its own.
      command: `pnpm exec vite build --bypass-lock --outDir "$E2E_RUN_DIR/client" --emptyOutDir && pnpm exec vite preview --bypass-lock --outDir "$E2E_RUN_DIR/client" --port ${new URL(CLIENT_URL).port} --strictPort --host 127.0.0.1`,
      cwd: clientDir,
      env: { FAULTLINE_COI: "0" },
      url: `${CLIENT_URL}/`,
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
