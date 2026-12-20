/**
 * Environmental disaster warning & active hazard banner.
 * Pure formatting helper is exported separately so unit tests stay DOM-free.
 */
import { UI } from "@faultline/art-tokens";
import { type MatchStateDisaster, TICK_HZ } from "@faultline/sim";

export interface DisasterBannerView {
  visible: boolean;
  phase: "none" | "warning" | "active";
  label: string;
  countdownText: string;
  progressPct: number;
  coordsText: string;
}

const STYLE_ELEMENT_ID = "fl-disaster-banner-style";

export function formatDisasterBanner(disaster: MatchStateDisaster | null): DisasterBannerView {
  if (!disaster) {
    return {
      visible: false,
      phase: "none",
      label: "",
      countdownText: "",
      progressPct: 0,
      coordsText: "",
    };
  }
  const remainingTicks = Math.max(0, disaster.remainingTicks);
  const totalTicks = Math.max(0, disaster.totalTicks);
  const seconds = Math.ceil(remainingTicks / TICK_HZ);
  const progressPct =
    totalTicks > 0 ? Math.max(0, Math.min(100, Math.round(((totalTicks - remainingTicks) / totalTicks) * 100))) : 0;
  const coordsText = `(${Math.round(disaster.x)}m, ${Math.round(disaster.y)}m)`;
  if (disaster.phase === "warning") {
    return {
      visible: true,
      phase: "warning",
      label: `Incoming: ${disaster.name}`,
      countdownText: `${seconds}s`,
      progressPct,
      coordsText,
    };
  }
  return {
    visible: true,
    phase: "active",
    label: `Active: ${disaster.name}`,
    countdownText: `${seconds}s left`,
    progressPct,
    coordsText,
  };
}

export class DisasterBanner {
  private readonly root: HTMLElement | null = null;
  private readonly labelEl: HTMLElement | null = null;
  private readonly coordsEl: HTMLElement | null = null;
  private readonly countdownEl: HTMLElement | null = null;
  private readonly progressFill: HTMLElement | null = null;
  private ownedStyle: HTMLStyleElement | null = null;
  private lastKey = "";

  constructor() {
    if (typeof document === "undefined") {
      return;
    }

    if (!document.getElementById(STYLE_ELEMENT_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ELEMENT_ID;
      style.textContent = `@keyframes fl-disaster-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgb(255 176 32 / 35%), 0 10px 28px rgb(0 0 0 / 45%); }
  50% { box-shadow: 0 0 18px 2px rgb(255 176 32 / 65%), 0 10px 28px rgb(0 0 0 / 45%); }
}`;
      document.head.appendChild(style);
      this.ownedStyle = style;
    }

    const root = document.createElement("div");
    root.id = "disaster-banner";
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    Object.assign(root.style, {
      position: "fixed",
      top: "56px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "28",
      display: "none",
      flexDirection: "column",
      gap: "6px",
      minWidth: "280px",
      maxWidth: "min(460px, calc(100vw - 32px))",
      padding: "8px 14px",
      borderRadius: "10px",
      background: "rgb(15 20 32 / 90%)",
      border: `1px solid ${UI.accent}`,
      color: UI.text,
      font: "13px/1.25 system-ui, -apple-system, 'Segoe UI', sans-serif",
      pointerEvents: "none",
    });

    const topRow = document.createElement("div");
    Object.assign(topRow.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
    });

    const labelEl = document.createElement("span");
    Object.assign(labelEl.style, {
      fontWeight: "700",
      letterSpacing: "0.02em",
    });

    const metaRow = document.createElement("span");
    Object.assign(metaRow.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      fontVariantNumeric: "tabular-nums",
      fontSize: "12px",
    });
    const coordsEl = document.createElement("span");
    coordsEl.style.color = UI.textDim;
    const countdownEl = document.createElement("span");
    countdownEl.style.fontWeight = "700";
    metaRow.append(coordsEl, countdownEl);
    topRow.append(labelEl, metaRow);

    const track = document.createElement("div");
    Object.assign(track.style, {
      width: "100%",
      height: "4px",
      borderRadius: "999px",
      background: "rgb(255 255 255 / 12%)",
      overflow: "hidden",
    });
    const progressFill = document.createElement("div");
    Object.assign(progressFill.style, {
      width: "0%",
      height: "100%",
      borderRadius: "999px",
      background: UI.accent,
      transition: "width 120ms linear",
    });
    track.appendChild(progressFill);

    root.append(topRow, track);
    document.body.appendChild(root);

    this.root = root;
    this.labelEl = labelEl;
    this.coordsEl = coordsEl;
    this.countdownEl = countdownEl;
    this.progressFill = progressFill;
  }

  update(disaster: MatchStateDisaster | null): DisasterBannerView {
    const view = formatDisasterBanner(disaster);
    if (!this.root || !this.labelEl || !this.coordsEl || !this.countdownEl || !this.progressFill) {
      return view;
    }
    const key = `${view.visible}|${view.phase}|${view.label}|${view.countdownText}|${view.progressPct}|${view.coordsText}`;
    if (key === this.lastKey) return view;
    this.lastKey = key;

    if (!view.visible) {
      this.root.style.display = "none";
      this.root.style.animation = "none";
      return view;
    }

    this.root.style.display = "flex";
    this.labelEl.textContent = view.label;
    this.coordsEl.textContent = view.coordsText;
    this.countdownEl.textContent = view.countdownText;
    this.progressFill.style.width = `${view.progressPct}%`;

    if (view.phase === "warning") {
      this.root.style.borderColor = UI.accent;
      this.root.style.background = "rgb(28 22 14 / 92%)";
      this.root.style.animation = "fl-disaster-pulse 1.1s ease-in-out infinite";
      this.labelEl.style.color = UI.accent;
      this.countdownEl.style.color = UI.accent;
      this.progressFill.style.background = UI.accent;
    } else {
      this.root.style.borderColor = UI.danger;
      this.root.style.background = "linear-gradient(90deg, rgb(64 16 20 / 92%), rgb(12 42 56 / 92%))";
      this.root.style.animation = "none";
      this.labelEl.style.color = UI.danger;
      this.countdownEl.style.color = UI.power;
      this.progressFill.style.background = `linear-gradient(90deg, ${UI.danger}, ${UI.power})`;
    }

    return view;
  }

  dispose(): void {
    this.root?.remove();
    this.ownedStyle?.remove();
    this.ownedStyle = null;
  }
}
