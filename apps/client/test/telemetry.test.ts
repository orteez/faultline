import { describe, expect, it } from "vitest";
import { pickLoreTip } from "../src/lore-tips.ts";
import { TELEMETRY_SCHEMA_VERSION, TelemetryLogger } from "../src/telemetry/telemetry.ts";

function fakeStore() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function collectKeys(obj: unknown, out = new Set<string>()): Set<string> {
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectKeys(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    out.add(k.toLowerCase());
    collectKeys(v, out);
  }
  return out;
}

describe("FL-038 TelemetryLogger v0 (ADR-0018)", () => {
  it("records schema-versioned events, enforces opt-in export, and computes Dozer uses/10 min gate metric", () => {
    const store = fakeStore();
    let clock = 1_700_000_000_000;
    const t = new TelemetryLogger({
      contentVersion: 0x84e38f4b,
      tier: "high",
      store,
      now: () => (clock += 1000),
    });

    t.recordLoad(420, 3100, "WebGPU", "SharedArrayBuffer");
    t.recordMatchStart("sandbox", "sunlit-canyon", 2);
    for (let i = 0; i < 6; i++) {
      t.recordTerraform({
        tick: 100 + i * 200,
        source: "dozer",
        cells: 9,
        delta: 1,
        cost: 30,
        ok: true,
        remeshMs: 0.4,
      });
    }
    t.recordTerraform({
      tick: 1500,
      source: "dozer",
      cells: 9,
      delta: 1,
      cost: 0,
      ok: false,
      rejectedReason: "walls_in_hub",
    });
    t.recordTerraform({
      tick: 1700,
      source: "dozer",
      cells: 9,
      delta: -1,
      cost: 0,
      ok: false,
      rejectedReason: "bedrock",
    });
    t.recordSetting("reducedMotion", true);

    // 5 minutes = 6000 ticks at 20 Hz → 6 committed Dozer edits = 12 Dozer uses / 10 min.
    const metrics = t.gateMetrics(6000);
    expect(metrics.durationMinutes).toBe(5);
    expect(metrics.totalEdits).toBe(8);
    expect(metrics.committedEdits).toBe(6);
    expect(metrics.rejectedEdits).toBe(2);
    expect(metrics.dozerUses).toBe(6);
    expect(metrics.dozerUsesPer10Min).toBe(12);
    expect(metrics.rejectionsByReason).toEqual({ walls_in_hub: 1, bedrock: 1 });
    expect(metrics.avgRemeshMs).toBe(0.4);

    // Strictly opt-in export.
    expect(t.exportData(6000, false)).toBeNull();
    expect(t.exportJson(6000, false)).toBeNull();

    const exported = t.exportData(6000, true);
    expect(exported).not.toBeNull();
    expect(exported?.schemaVersion).toBe(TELEMETRY_SCHEMA_VERSION);
    expect(exported?.events.every((e) => e.v === 1 && e.sid === t.sid && e.iid === t.iid)).toBe(true);

    // ADR-0018 privacy test: no PII keys anywhere in the payload.
    const keys = collectKeys(exported);
    for (const banned of ["name", "email", "ip", "account"]) {
      expect(keys.has(banned)).toBe(false);
    }

    // ADR-0018 data rights: install id rotation clears events and replaces iid.
    const oldIid = t.iid;
    t.rotateInstallId();
    expect(t.iid).not.toBe(oldIid);
    expect(t.count).toBe(0);
  });

  it("picks deterministic lore tips for any seed", () => {
    expect(pickLoreTip(1)).toBe(pickLoreTip(1));
    expect(pickLoreTip(20261216).length).toBeGreaterThan(20);
  });
});
