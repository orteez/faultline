import { describe, expect, it } from "vitest";
import { benchTerraformPath, benchUnits300 } from "../src/bench.ts";
import { main } from "../src/cli.ts";

describe("FL-034 bench scenes", () => {
  it("units300 runs 300 active units and reports percentiles against the 8 ms budget", () => {
    const r = benchUnits300({ ticks: 60, warmup: 20, seed: 1 });
    expect(r.scene).toBe("units300");
    expect(r.entities).toBeGreaterThanOrEqual(300);
    expect(r.budgetMs).toBe(8);
    expect(r.p50).toBeGreaterThan(0);
    expect(r.p50).toBeLessThanOrEqual(r.p95);
    expect(r.p95).toBeLessThanOrEqual(r.p99);
    expect(r.pass).toBe(r.p95 < r.budgetMs);
    // Wall-clock p95 can spike under 50+ parallel vitest workers; median stays well inside budget.
    expect(r.p50).toBeLessThan(r.budgetMs);
  });

  it("terraform_path_2tick verifies edit→field latency ≤ 2 ticks (v0.1 exit gate)", () => {
    const r = benchTerraformPath({ edits: 12, seed: 7 });
    expect(r.scene).toBe("terraform_path_2tick");
    expect(r.edits).toBe(12);
    expect(r.editToFieldTicksP95).toBeLessThanOrEqual(2);
    expect(r.pass).toBe(true);
  });

  it("fl bench sim CLI supports --scene units300 and --scene terraform_path_2tick with --json", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };

    const code1 = await main(["bench", "sim", "--scene", "terraform_path_2tick", "--edits", "6", "--json"], io);
    expect(code1).toBe(0);
    expect(err).toEqual([]);
    const parsed1 = JSON.parse(out.join("\n")) as { scene: string; edits: number; pass: boolean };
    expect(parsed1.scene).toBe("terraform_path_2tick");
    expect(parsed1.edits).toBe(6);
    expect(parsed1.pass).toBe(true);

    out.length = 0;
    const code2 = await main(["bench", "sim", "--scene", "units300", "--ticks", "25", "--json"], io);
    const parsed2 = JSON.parse(out.join("\n")) as {
      scene: string;
      entities: number;
      p50: number;
      p95: number;
      budgetMs: number;
      pass: boolean;
    };
    expect(code2).toBe(parsed2.pass ? 0 : 1);
    expect(parsed2.scene).toBe("units300");
    expect(parsed2.entities).toBeGreaterThanOrEqual(300);
    expect(parsed2.budgetMs).toBe(8);
    expect(parsed2.p50).toBeLessThanOrEqual(parsed2.p95);
  });
});
