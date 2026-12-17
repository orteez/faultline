import { defineConfig } from "vitest/config";

/** Pure-logic tests (undo stack, symmetry math, tool → brush dispatch); no DOM, no three. */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
