/**
 * The first thing a new player sees: who they are, how to win, the controls, and one Play button. The match
 * waits behind it. A link that already says what to play (`?ai=`, a lobby invite, a replay…) skips it.
 */
import { UI } from "@faultline/art-tokens";
import { LEADERS, RULES } from "@faultline/content";
import { DEFAULT_TUNING, TICK_HZ } from "@faultline/sim";

const CHOSEN = ["ai", "seed", "map", "mode", "leader", "match", "join", "replay", "replayId", "bench", "spectate"];

/** True for a bare visit: no URL parameter that picks a match. */
export function wantsStartCard(params: URLSearchParams): boolean {
  return !CHOSEN.some((key) => params.has(key));
}

/** The same page with another AI difficulty, which starts that match straight away. */
export function difficultyUrl(href: string, ai: string): string {
  const url = new URL(href);
  url.searchParams.set("ai", ai);
  return url.toString();
}

export interface StartCardOptions {
  mapName: string;
  leaderId: string;
  enemyLeaderId: string;
  onPlay: () => void;
}

const CONTROLS: readonly (readonly [string, string])[] = [
  ["Drag / click", "select units"],
  ["Right-click", "move or attack (Ctrl: attack-move)"],
  ["B then 1–8", "build (1 Extractor, 3 Barracks)"],
  ["G then 1–9", "train an army"],
  ["R / L / T", "raise, lower, ramp the ground"],
  ["Z X C V", "leader powers"],
  ["WASD / wheel", "move and zoom the camera"],
];

export function showStartCard(opts: StartCardOptions): void {
  const name = (id: string) => LEADERS.find((l) => l.id === id)?.name ?? id;
  const overlay = document.createElement("div");
  overlay.id = "start-card";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Start match");
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "50",
    display: "grid",
    placeItems: "center",
    overflow: "auto",
    background: "rgb(8 12 20 / 60%)",
    fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
    color: UI.text,
  });
  const card = document.createElement("div");
  Object.assign(card.style, {
    width: "min(430px, calc(100vw - 32px))",
    padding: "20px 24px",
    borderRadius: "14px",
    background: UI.panel,
    border: `1px solid ${UI.panelBorder}`,
    boxShadow: "0 20px 56px rgb(0 0 0 / 65%)",
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    fontSize: "13px",
    lineHeight: "1.45",
  });
  const line = (text: string, style: Partial<CSSStyleDeclaration> = {}): HTMLDivElement => {
    const el = document.createElement("div");
    el.textContent = text;
    Object.assign(el.style, style);
    card.appendChild(el);
    return el;
  };
  line("FAULTLINE", { fontSize: "24px", fontWeight: "900", letterSpacing: "0.12em", color: UI.accent });
  line(`${opts.mapName} · You are ${name(opts.leaderId)} (blue) against ${name(opts.enemyLeaderId)}`, {
    fontWeight: "700",
  });
  const holdSec = RULES.win.holdTicks / TICK_HZ;
  line(
    `Win: destroy the enemy base, or hold ${RULES.win.controlPointsToHold} of the ${RULES.win.controlPointsTotal} circles for ${holdSec} seconds (counts from minute ${DEFAULT_TUNING.controlWinAfterTick / TICK_HZ / 60}).`,
  );
  line(
    `The ground is your weapon: shoot from higher up for +${RULES.terrain.highGroundRangeBonusPct}% range, and raise or dig to block them.`,
    { color: UI.ok },
  );

  const table = document.createElement("div");
  Object.assign(table.style, {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "2px 14px",
    color: UI.textDim,
    fontSize: "12px",
  });
  for (const [key, what] of CONTROLS) {
    const k = document.createElement("b");
    k.textContent = key;
    k.style.color = UI.text;
    const v = document.createElement("span");
    v.textContent = what;
    table.append(k, v);
  }
  card.appendChild(table);

  const button = (text: string, style: Partial<CSSStyleDeclaration>): HTMLButtonElement => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = text;
    Object.assign(el.style, {
      borderRadius: "7px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.bg,
      color: UI.text,
      font: "700 12px/1.3 inherit",
      padding: "7px 12px",
      cursor: "pointer",
      ...style,
    });
    return el;
  };
  const play = button("Play (Enter)", {
    background: UI.accent,
    borderColor: UI.accent,
    color: UI.bg,
    fontSize: "17px",
    padding: "11px",
  });
  play.id = "start-play-btn";
  play.addEventListener("click", () => {
    overlay.remove();
    opts.onPlay();
  });
  card.appendChild(play);

  const others = document.createElement("div");
  Object.assign(others.style, { display: "flex", gap: "8px" });
  for (const [ai, label] of [
    ["easy", "Easy opponent"],
    ["hard", "Hard opponent"],
  ] as const) {
    const el = button(label, { flex: "1" });
    el.addEventListener("click", () => {
      location.href = difficultyUrl(location.href, ai);
    });
    others.appendChild(el);
  }
  card.appendChild(others);

  overlay.appendChild(card);
  document.body.appendChild(overlay);
  play.focus();
}
