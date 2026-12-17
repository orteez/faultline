import type { FairnessReport, MapIssue } from "@faultline/map";

export interface ValidateRequest {
  id: number;
  bytes: Uint8Array; // encodeMap output (transferred)
}

export type ValidateResponse =
  | { id: number; ok: true; issues: MapIssue[]; fairness: FairnessReport | null; ms: number }
  | { id: number; ok: false; error: string };
