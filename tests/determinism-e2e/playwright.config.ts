import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const repoRoot = resolve(import.meta.dirname, "../..");
const clientDir = resolve(repoRoot, "apps/client");

export default defineConfig({
  testDir: "./test",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: [
    {
      command: "pnpm exec vite --port 4173 --strictPort --host 127.0.0.1 --bypass-lock",
      cwd: import.meta.dirname,
      env: { FAULTLINE_COI: "0" },
      url: "http://127.0.0.1:4173/",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: "pnpm exec vite --port 4176 --strictPort --host 127.0.0.1 --bypass-lock",
      cwd: import.meta.dirname,
      env: { FAULTLINE_COI: "1" },
      url: "http://127.0.0.1:4176/",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: "pnpm exec vite --port 4174 --strictPort --host 127.0.0.1 --bypass-lock",
      cwd: clientDir,
      env: { FAULTLINE_COI: "0" },
      url: "http://127.0.0.1:4174/",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: "pnpm exec vite --port 4175 --strictPort --host 127.0.0.1 --bypass-lock",
      cwd: clientDir,
      env: { FAULTLINE_COI: "1" },
      url: "http://127.0.0.1:4175/",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});
