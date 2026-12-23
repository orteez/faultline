import { gzipSync } from "node:zlib";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readFlr } from "../src/replay/flr.ts";
import { GOLDEN_FORMAT, parseReplayDoc, ReplayFormatError } from "../src/replay/format.ts";

// The nightly workflow raises FC_NUM_RUNS and varies FC_SEED (ADR-0022).
const FC_OPTS = {
  numRuns: Number(process.env.FC_NUM_RUNS || 300),
  seed: Number(process.env.FC_SEED || 20261216),
};
// A run costs ~0.05 ms, so 1 ms per run leaves room for a slow CI runner. Vitest's default is 5 s.
const PROPERTY_TIMEOUT_MS = Math.max(5_000, FC_OPTS.numRuns);

// The FLR2 codec itself is property-tested in @faultline/protocol.
describe("replay fuzz & property tests (ADR-0022)", { timeout: PROPERTY_TIMEOUT_MS }, () => {
  it("parseReplayDoc is total on arbitrary JS values", () => {
    fc.assert(
      fc.property(fc.anything({ maxDepth: 4 }), (raw) => {
        try {
          const doc = parseReplayDoc(raw, "fuzz");
          expect(doc.format).toBe(GOLDEN_FORMAT);
          expect(Number.isInteger(doc.seed)).toBe(true);
          expect(Array.isArray(doc.commands)).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(ReplayFormatError);
        }
      }),
      FC_OPTS,
    );
  });

  it("parseReplayDoc is total on arbitrary JSON strings", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 1024 }), fc.json({ maxDepth: 4 })), (text) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        try {
          const doc = parseReplayDoc(parsed, "fuzz-json");
          expect(doc.format).toBe(GOLDEN_FORMAT);
          expect(doc.hashInterval).toBeGreaterThan(0);
        } catch (err) {
          expect(err).toBeInstanceOf(ReplayFormatError);
        }
      }),
      FC_OPTS,
    );
  });

  it("readFlr is total on arbitrary bytes, raw and gzipped", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 2048 }), (bytes) => {
        for (const file of [bytes, gzipSync(Uint8Array.from([0x46, 0x4c, 0x52, 0x32, 2, 0, ...bytes]))]) {
          try {
            readFlr(file, "fuzz.flr");
          } catch (err) {
            expect(err).toBeInstanceOf(ReplayFormatError);
          }
        }
      }),
      FC_OPTS,
    );
  });
});
