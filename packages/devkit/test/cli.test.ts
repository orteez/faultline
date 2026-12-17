import { describe, expect, it } from "vitest";
import { ARENA_MISSING, runArena } from "../src/arena.ts";
import { flagInt, parseArgs, UsageError } from "../src/args.ts";
import { benchSim, percentile } from "../src/bench.ts";
import { main } from "../src/cli.ts";
import { captureIo } from "./helpers.ts";

describe("args", () => {
  it("parses positionals, --k v, --k=v, bare flags and --", () => {
    expect(parseArgs(["a", "--x", "1", "--y=2", "--z", "b", "--w", "--", "--raw"])).toEqual({
      positionals: ["a", "--raw"],
      flags: { x: "1", y: "2", z: "b", w: true },
    });
    expect(parseArgs(["--a", "--b"]).flags).toEqual({ a: true, b: true });
    expect(() => flagInt(parseArgs(["--n", "x"]), "n", 0)).toThrow(UsageError);
  });
});

describe("fl", () => {
  it("help and unknown commands", async () => {
    const io = captureIo();
    expect(await main([], io)).toBe(0);
    expect(io.text()).toContain("fl new");
    const io2 = captureIo();
    expect(await main(["frobnicate"], io2)).toBe(2);
    expect(io2.text()).toMatch(/unknown command/);
  });

  it("versions --json lists the triple and every package", async () => {
    const io = captureIo();
    expect(await main(["versions", "--json"], io)).toBe(0);
    const v = JSON.parse(io.stdout.join("\n"));
    expect(v.sim).toBeGreaterThan(0);
    expect(v.protocol).toBeGreaterThan(0);
    expect(v.content).toBeGreaterThan(0);
    expect(v.packages.map((p: { name: string }) => p.name)).toContain("@faultline/devkit");
  });

  it("bench sim --json reports percentiles", async () => {
    const io = captureIo();
    expect(await main(["bench", "sim", "--entities", "100", "--ticks", "40", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n"));
    expect(r.entities).toBeGreaterThanOrEqual(100);
    expect(r.p50).toBeLessThanOrEqual(r.p95);
    expect(r.p95).toBeLessThanOrEqual(r.p99);
  });
});

describe("bench", () => {
  it("percentile uses nearest-rank", () => {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(xs, 50)).toBe(5);
    expect(percentile(xs, 95)).toBe(10);
    expect(percentile([], 50)).toBe(0);
  });

  it("reaches the requested entity count", () => {
    expect(benchSim({ entities: 300, ticks: 10, warmup: 0 }).entities).toBe(300);
  });
});

describe("fl sim (arena forwarding)", () => {
  const notFound = () =>
    Promise.reject(
      Object.assign(new Error("Cannot find package '@faultline/arena'"), { code: "ERR_MODULE_NOT_FOUND" }),
    );

  it("prints a clear message when @faultline/arena is absent", async () => {
    const io = captureIo();
    expect(await runArena(["match"], io, notFound)).toBe(2);
    expect(io.text()).toBe(ARENA_MISSING);
  });

  it("forwards argv verbatim to arena's cli()", async () => {
    let got: string[] = [];
    const fake = async () => ({
      cli: async (argv: string[]) => {
        got = argv;
        return 7;
      },
    });
    expect(await runArena(["batch", "--json", "--n", "10"], captureIo(), fake)).toBe(7);
    expect(got).toEqual(["batch", "--json", "--n", "10"]);
  });

  it("rejects an arena module without cli()", async () => {
    const io = captureIo();
    expect(await runArena([], io, async () => ({}))).toBe(2);
    expect(io.text()).toMatch(/does not export/);
  });

  it("propagates unrelated import errors", async () => {
    await expect(runArena([], captureIo(), () => Promise.reject(new SyntaxError("boom")))).rejects.toThrow("boom");
  });
});
