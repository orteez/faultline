/**
 * Telemetry v0 (FL-038, ADR-0018): local, schema-versioned, zero-PII event log + opt-in export.
 *
 * - Every event conforms to ADR-0018 §2: `{ v: 1, t, ts, sid, iid, build, triple, tier, ...fields }`.
 * - Never collects PII (no name, email, ip, or account keys).
 * - Never auto-uploads; export is explicitly opt-in.
 * - Computes v0.1 exit-gate metrics directly (including `dozerUsesPer10Min`).
 */
import { PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION, type TerraformReason, TICK_HZ } from "@faultline/sim";
import type { KeyValueStore } from "../camera.ts";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const INSTALL_ID_KEY = "faultline.telemetry.iid.v1";
export const MAX_TELEMETRY_EVENTS = 2000;

export interface VersionTriple {
  readonly sim: number;
  readonly protocol: number;
  readonly content: number;
}

export interface TelemetryEnvelope {
  readonly v: typeof TELEMETRY_SCHEMA_VERSION;
  readonly t: TelemetryEventType;
  readonly ts: number;
  readonly sid: string;
  readonly iid: string;
  readonly build: string;
  readonly triple: VersionTriple;
  readonly tier: string;
}

export type TelemetryEventType = "load" | "match_start" | "match_end" | "perf" | "terraform" | "setting" | "error";

export type TelemetryEvent =
  | (TelemetryEnvelope & {
      t: "load";
      shellMs: number;
      firstMatchReadyMs: number;
      renderer: string;
      transport: string;
    })
  | (TelemetryEnvelope & {
      t: "match_start";
      mode: string;
      map: string;
      players: number;
    })
  | (TelemetryEnvelope & {
      t: "match_end";
      mode: string;
      durationTicks: number;
      result: string;
    })
  | (TelemetryEnvelope & {
      t: "perf";
      fpsP50: number;
      /** Between drawn frames, GPU time included. */
      frameMeanMs: number;
      frameP90Ms: number;
      frameP95Ms: number;
      /** The main thread's share. */
      cpuP95Ms: number;
      simTickP95Ms: number;
      remeshP95Ms: number;
      entities: number;
      longTasks: number;
      /** The shadow level drawn. */
      shadows: string;
    })
  | (TelemetryEnvelope & {
      t: "terraform";
      tick: number;
      source: "dozer" | "direct" | "power";
      cells: number;
      delta: number;
      cost: number;
      ok: boolean;
      rejectedReason?: TerraformReason;
      remeshMs?: number;
    })
  | (TelemetryEnvelope & {
      t: "setting";
      key: string;
      value: string | boolean | number;
    })
  | (TelemetryEnvelope & {
      t: "error";
      msg: string;
      where: "main" | "worker";
    });

export interface GateMetrics {
  durationTicks: number;
  durationMinutes: number;
  totalEdits: number;
  committedEdits: number;
  rejectedEdits: number;
  rejectionRate: number;
  dozerUses: number;
  /** ROADMAP v0.1 fun gate: Dozer uses per 10 minutes of play. */
  dozerUsesPer10Min: number;
  rejectionsByReason: Record<string, number>;
  avgRemeshMs: number;
  maxRemeshMs: number;
}

export interface TelemetryExport {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  exportedAt: string;
  gateMetrics: GateMetrics;
  events: readonly TelemetryEvent[];
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    let s = (Date.now() ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      bytes[i] = (s >>> 24) & 0xff;
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function defaultStore(): KeyValueStore | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export interface TelemetryOptions {
  build?: string;
  tier?: string;
  contentVersion?: number;
  store?: KeyValueStore;
  now?: () => number;
}

export class TelemetryLogger {
  readonly sid: string;
  iid: string;
  build: string;
  tier: string;
  readonly triple: VersionTriple;
  private readonly events: TelemetryEvent[] = [];
  private readonly store: KeyValueStore | undefined;
  private readonly now: () => number;
  private remeshSamples = 0;
  private remeshSumMs = 0;
  private remeshMaxMs = 0;

  constructor(opts: TelemetryOptions = {}) {
    this.store = opts.store ?? defaultStore();
    this.now = opts.now ?? (() => Date.now());
    this.build = opts.build ?? "0.1.0-alpha.0";
    this.tier = opts.tier ?? "high";
    this.triple = {
      sim: SIM_VERSION,
      protocol: PROTOCOL_VERSION,
      content: opts.contentVersion ?? 0,
    };
    this.sid = randomId();
    this.iid = this.loadOrCreateIid();
  }

  private loadOrCreateIid(): string {
    try {
      const existing = this.store?.getItem(INSTALL_ID_KEY);
      if (existing && /^[0-9a-f]{16}$/.test(existing)) return existing;
      const fresh = randomId();
      this.store?.setItem(INSTALL_ID_KEY, fresh);
      return fresh;
    } catch {
      return randomId();
    }
  }

  /** ADR-0018 §4 data rights: rotates the anonymous install id and clears buffered events. */
  rotateInstallId(): void {
    this.iid = randomId();
    this.events.length = 0;
    try {
      this.store?.setItem(INSTALL_ID_KEY, this.iid);
    } catch {
      // Ignore storage errors in private/sandboxed mode.
    }
  }

  get count(): number {
    return this.events.length;
  }

  /** Committed Dozer / direct terraform uses recorded in this session. */
  get dozerUses(): number {
    let uses = 0;
    for (const ev of this.events) {
      if (ev.t === "terraform" && ev.ok && (ev.source === "dozer" || ev.source === "direct")) uses++;
    }
    return uses;
  }

  all(): readonly TelemetryEvent[] {
    return this.events;
  }

  private push(ev: TelemetryEvent): void {
    if (this.events.length >= MAX_TELEMETRY_EVENTS) this.events.shift();
    this.events.push(ev);
  }

  private base<T extends TelemetryEventType>(t: T) {
    return {
      v: TELEMETRY_SCHEMA_VERSION,
      t,
      ts: this.now(),
      sid: this.sid,
      iid: this.iid,
      build: this.build,
      triple: this.triple,
      tier: this.tier,
    } as const;
  }

  recordLoad(shellMs: number, firstMatchReadyMs: number, renderer: string, transport: string): void {
    this.push({
      ...this.base("load"),
      shellMs: Math.round(shellMs),
      firstMatchReadyMs: Math.round(firstMatchReadyMs),
      renderer,
      transport,
    });
  }

  recordMatchStart(mode: string, map: string, players: number): void {
    this.push({ ...this.base("match_start"), mode, map, players });
  }

  recordMatchEnd(mode: string, durationTicks: number, result: string): void {
    this.push({ ...this.base("match_end"), mode, durationTicks, result });
  }

  recordPerf(p: Omit<Extract<TelemetryEvent, { t: "perf" }>, keyof TelemetryEnvelope>): void {
    this.push({ ...this.base("perf"), ...p });
  }

  recordTerraform(ev: {
    tick: number;
    source: "dozer" | "direct" | "power";
    cells: number;
    delta: number;
    cost: number;
    ok: boolean;
    rejectedReason?: TerraformReason;
    remeshMs?: number;
  }): void {
    if (ev.remeshMs !== undefined) {
      this.remeshSamples++;
      this.remeshSumMs += ev.remeshMs;
      if (ev.remeshMs > this.remeshMaxMs) this.remeshMaxMs = ev.remeshMs;
    }
    this.push({
      ...this.base("terraform"),
      tick: ev.tick,
      source: ev.source,
      cells: ev.cells,
      delta: ev.delta,
      cost: ev.cost,
      ok: ev.ok,
      ...(ev.rejectedReason && !ev.ok ? { rejectedReason: ev.rejectedReason } : {}),
      ...(ev.remeshMs !== undefined ? { remeshMs: Math.round(ev.remeshMs * 100) / 100 } : {}),
    });
  }

  recordSetting(key: string, value: string | boolean | number): void {
    this.push({ ...this.base("setting"), key, value });
  }

  recordError(msg: string, where: "main" | "worker"): void {
    this.push({ ...this.base("error"), msg: msg.slice(0, 240), where });
  }

  /** Computes v0.1 exit-gate metrics from the local log (including `dozerUsesPer10Min`). */
  gateMetrics(durationTicks: number): GateMetrics {
    let totalEdits = 0;
    let committedEdits = 0;
    let rejectedEdits = 0;
    let dozerUses = 0;
    const rejectionsByReason: Record<string, number> = {};

    for (const ev of this.events) {
      if (ev.t !== "terraform") continue;
      totalEdits++;
      if (ev.ok) {
        committedEdits++;
        if (ev.source === "dozer" || ev.source === "direct") dozerUses++;
      } else {
        rejectedEdits++;
        const r = ev.rejectedReason ?? "unknown";
        rejectionsByReason[r] = (rejectionsByReason[r] ?? 0) + 1;
      }
    }

    const durationMinutes = durationTicks > 0 ? durationTicks / (TICK_HZ * 60) : 0;
    const dozerUsesPer10Min = durationMinutes > 0 ? Math.round((dozerUses / durationMinutes) * 10 * 100) / 100 : 0;

    return {
      durationTicks,
      durationMinutes: Math.round(durationMinutes * 100) / 100,
      totalEdits,
      committedEdits,
      rejectedEdits,
      rejectionRate: totalEdits > 0 ? Math.round((rejectedEdits / totalEdits) * 1000) / 1000 : 0,
      dozerUses,
      dozerUsesPer10Min,
      rejectionsByReason,
      avgRemeshMs: this.remeshSamples > 0 ? Math.round((this.remeshSumMs / this.remeshSamples) * 100) / 100 : 0,
      maxRemeshMs: Math.round(this.remeshMaxMs * 100) / 100,
    };
  }

  /** Opt-in export (ADR-0018 §4): returns null unless `optIn` is explicitly true. */
  exportData(durationTicks: number, optIn: boolean): TelemetryExport | null {
    if (!optIn) return null;
    return {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      exportedAt: new Date(this.now()).toISOString(),
      gateMetrics: this.gateMetrics(durationTicks),
      events: [...this.events],
    };
  }

  exportJson(durationTicks: number, optIn: boolean): string | null {
    const data = this.exportData(durationTicks, optIn);
    return data ? JSON.stringify(data, null, 2) : null;
  }
}
