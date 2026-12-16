import { defineConfig } from "vitest/config";

/**
 * Every workspace package/app is its own Vitest project (named after its package.json).
 * Tests live in `<pkg>/test/**\/*.test.ts`.
 */
export default defineConfig({
  test: {
    projects: ["packages/*", "apps/*"],
    passWithNoTests: true,
  },
});
