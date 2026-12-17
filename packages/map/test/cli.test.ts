import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { decodeMap, mapFromJSON, mapHashHex } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "faultline-map-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(...argv: string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = main(argv, { out: (s) => (out += `${s}\n`), err: (s) => (err += `${s}\n`) });
  return { code, out, err };
}

describe("faultline-map CLI", () => {
  const fmap = join(dir, "gen.fmap");

  it("generate writes a valid .fmap (and .json by extension)", () => {
    const r = run(
      "generate",
      "--biome",
      "canyon",
      "--players",
      "2",
      "--seed",
      "9",
      "--size",
      "128x128",
      "--symmetry",
      "mirror-x",
      "--out",
      fmap,
    );
    expect(r.code).toBe(0);
    const m = decodeMap(new Uint8Array(readFileSync(fmap)));
    expect(m.width).toBe(128);
    expect(r.out).toContain(mapHashHex(m));
    const json = join(dir, "gen.json");
    expect(run("convert", fmap, json).code).toBe(0);
    expect(mapHashHex(mapFromJSON(readFileSync(json, "utf8")))).toBe(mapHashHex(m));
  });

  it("validate exits 0 for a valid map and 1 with errors", () => {
    const ok = run("validate", fmap);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("0 error(s)");
    const json = join(dir, "broken.json");
    const doc = JSON.parse(readFileSync(join(dir, "gen.json"), "utf8")) as { objects: { kind: string }[] };
    doc.objects = doc.objects.filter((o) => o.kind !== "startHub");
    writeFileSync(json, JSON.stringify(doc));
    const bad = run("validate", json);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("HUB_MISSING");
  });

  it("info prints meta, hash and fairness", () => {
    const r = run("info", fmap);
    expect(r.code).toBe(0);
    expect(r.out).toContain("fairness 1");
    expect(r.out).toContain("slot 1:");
  });

  it("preview writes a decodable PNG", () => {
    const png = join(dir, "p.png");
    expect(run("preview", fmap, "--out", png, "--scale", "1").code).toBe(0);
    const b = readFileSync(png);
    expect([...b.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(b.readUInt32BE(16)).toBe(128); // IHDR width
    expect(b.readUInt32BE(20)).toBe(128);
    const idatLen = b.readUInt32BE(33);
    expect(b.toString("latin1", 37, 41)).toBe("IDAT");
    const raw = inflateSync(b.subarray(41, 41 + idatLen));
    expect(raw.length).toBe((128 * 3 + 1) * 128);
  });

  it("reports usage errors with exit code 2", () => {
    expect(run("generate", "--biome", "moon", "--out", fmap).code).toBe(2);
    expect(run("validate").code).toBe(2);
    expect(run("bogus").code).toBe(2);
  });
});
