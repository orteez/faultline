/**
 * Determinism guard (ADR-0013): every golden replay in packages/devkit/golden must reproduce its
 * recorded state hashes. If this fails after a sim change, bump SIM_VERSION and run
 * `pnpm fl golden update` in the same PR.
 */
import { describe, expect, it } from "vitest";
import { paths } from "../src/paths.ts";
import { checkGolden, listGoldens } from "../src/replay/golden.ts";

const goldens = listGoldens(paths.goldenDir);

describe("golden replays", () => {
  it("corpus exists", () => {
    expect(goldens.length).toBeGreaterThanOrEqual(3);
  });

  it.each(goldens.map((g) => [g.file, g] as const))("%s reproduces its recorded hashes", (_file, g) => {
    const r = checkGolden(g);
    if (!r.ok) throw new Error(r.message);
  });
});
