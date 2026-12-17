/**
 * Playtest handoff: editor → game client.
 *
 * Contract (documented in apps/editor/README.md):
 *   - key  PLAYTEST_KEY = "faultline:playtest-map"
 *   - value: the map in JSON form (mapToJSON), i.e. what mapFromJSON reads.
 *   - The editor writes it to sessionStorage AND localStorage (sessionStorage is copied into a tab opened
 *     with window.open from the same origin; localStorage covers same-origin tabs opened any other way),
 *     then opens `${clientUrl}?map=playtest` (the map id travels inside the JSON).
 *   - Cross-origin (dev: editor :5174, client :5173) storage isn't shared, so the editor also answers a
 *     postMessage handshake: the client posts { type: "faultline:playtest-ready" } to window.opener and the
 *     editor replies { type: "faultline:playtest-map", json }.
 * The client should prefer storage, fall back to the handshake, and remove the localStorage entry after reading.
 */
import { type FaultlineMap, mapToJSON } from "@faultline/map";

export const PLAYTEST_KEY = "faultline:playtest-map";
export const PLAYTEST_READY = "faultline:playtest-ready";
/** Value of the client's `?map=` query parameter that means "read the map from PLAYTEST_KEY". */
export const PLAYTEST_PARAM = "playtest";

export function clientUrl(): string {
  const env = (import.meta.env?.VITE_CLIENT_URL as string | undefined) ?? "";
  if (env) return env;
  // Same-origin deployment: editor at /editor/, client at /. Dev: client on :5173.
  if (location.port === "5174") return `${location.protocol}//${location.hostname}:5173/`;
  return new URL("../", location.href).href;
}

export function playtest(m: FaultlineMap): Window | null {
  const json = mapToJSON(m);
  try {
    sessionStorage.setItem(PLAYTEST_KEY, json);
  } catch {
    /* quota / disabled storage: handshake still works */
  }
  try {
    localStorage.setItem(PLAYTEST_KEY, json);
  } catch {
    /* ignore */
  }
  const url = new URL(clientUrl(), location.href);
  url.searchParams.set("map", PLAYTEST_PARAM);
  const win = window.open(url.href, "faultline-playtest");
  const onMsg = (e: MessageEvent): void => {
    if (e.source !== win || (e.data as { type?: string })?.type !== PLAYTEST_READY) return;
    win?.postMessage({ type: PLAYTEST_KEY, json }, e.origin);
  };
  window.addEventListener("message", onMsg);
  // Stop listening after 2 minutes.
  setTimeout(() => window.removeEventListener("message", onMsg), 120_000);
  return win;
}
