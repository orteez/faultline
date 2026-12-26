/**
 * Disaster banner (ADR-0041 §2): what is coming or going on, for how long, and what it really does.
 * Pure formatting helper is exported separately so unit tests stay DOM-free.
 */

import { UI, VFX } from "@faultline/art-tokens";
import { RULES } from "@faultline/content";
import { TICK_HZ } from "@faultline/sim";
import type { DisasterScene, DisasterStage } from "../render/disaster-zone.ts";

export interface DisasterBannerView {
  visible: boolean;
  stage: DisasterStage | "none";
  title: string;
  /** What the disaster does; empty when the title says it all. */
  effect: string;
  progressPct: number;
}

const STYLE_ELEMENT_ID = "fl-disaster-banner-style";

const LASTING_TITLES: Readonly<Record<string, string>> = {
  flash_flood: "Flood",
  volcano: "Lava has set",
};

function effectLine(scene: DisasterScene, fog: boolean): string {
  const warning = scene.stage === "warning";
  switch (scene.id) {
    case "flash_flood": {
      if (!warning) {
        return scene.zone.water ? "Units caught stay slowed. Water slows ground units" : "Units caught stay slowed";
      }
      const slow = scene.def.effects.find((e) => e.kind === "status");
      const seconds = slow?.kind === "status" ? Math.round(slow.ticks / TICK_HZ) : 0;
      const ground = scene.zone.low.length > 0 ? "Marked ground floods" : "No ground here will flood";
      return `Slows all units inside for ${seconds} s, aircraft too. ${ground}`;
    }
    case "earthquake":
      return warning
        ? "Splits the ground: one side rises, one drops. Damages turrets and outlying structures"
        : "The ground is splitting. Go round through the gaps";
    case "meteor_shower":
      return `Heavy damage. Leaves a crystal core: destroy it for +${RULES.crystals.coreSupply} Supply`;
    case "sandstorm":
      return fog ? "Sight halved, aircraft slowed" : "Aircraft slowed";
    case "volcano":
      return warning ? "Damages everything inside" : "Ground locked, then rises";
    default:
      return "";
  }
}

/** `fog` is the match's fog-of-war rule, not whether this viewer has fog. */
export function formatDisasterBanner(scene: DisasterScene | null, fog = false): DisasterBannerView {
  if (!scene?.banner) return { visible: false, stage: "none", title: "", effect: "", progressPct: 0 };
  const { stage, seconds, progressPct } = scene;
  if (stage === "struck" || stage === "over") {
    return { visible: true, stage, title: `Struck: ${scene.name}`, effect: "", progressPct };
  }
  const name = stage === "warning" ? `Incoming: ${scene.name}` : (LASTING_TITLES[scene.id] ?? scene.name);
  return { visible: true, stage, title: `${name} · ${seconds} s`, effect: effectLine(scene, fog), progressPct };
}

export class DisasterBanner {
  private readonly fog: boolean;
  private readonly root: HTMLElement | null = null;
  private readonly titleEl: HTMLElement | null = null;
  private readonly effectEl: HTMLElement | null = null;
  private readonly progressFill: HTMLElement | null = null;
  private ownedStyle: HTMLStyleElement | null = null;
  private lastKey = "";

  constructor(fog = false) {
    this.fog = fog;
    if (typeof document === "undefined") {
      return;
    }

    const bone = VFX.hazard.light;
    if (!document.getElementById(STYLE_ELEMENT_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ELEMENT_ID;
      style.textContent = `@keyframes fl-disaster-pulse {
  0%, 100% { box-shadow: 0 0 0 0 ${bone}00, 0 10px 28px rgb(0 0 0 / 45%); }
  50% { box-shadow: 0 0 16px 3px ${bone}99, 0 10px 28px rgb(0 0 0 / 45%); }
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
      // Below the tutorial and network strips, which sit at about 50 px.
      top: "92px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "28",
      display: "none",
      flexDirection: "column",
      gap: "5px",
      width: "max-content",
      minWidth: "280px",
      maxWidth: "min(460px, calc(100vw - 32px))",
      boxSizing: "border-box",
      padding: "8px 14px",
      borderRadius: "10px",
      background: `${VFX.hazard.dark}eb`,
      border: `2px solid ${bone}`,
      color: bone,
      font: "13px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
      textAlign: "center",
      pointerEvents: "none",
    });

    const titleEl = document.createElement("div");
    Object.assign(titleEl.style, {
      fontSize: "14px",
      fontWeight: "700",
      letterSpacing: "0.02em",
      fontVariantNumeric: "tabular-nums",
    });
    const effectEl = document.createElement("div");
    effectEl.style.color = UI.text;

    const track = document.createElement("div");
    Object.assign(track.style, {
      width: "100%",
      height: "4px",
      borderRadius: "999px",
      background: "rgb(255 255 255 / 14%)",
      overflow: "hidden",
    });
    const progressFill = document.createElement("div");
    Object.assign(progressFill.style, {
      width: "0%",
      height: "100%",
      borderRadius: "999px",
      background: bone,
    });
    track.appendChild(progressFill);

    root.append(titleEl, effectEl, track);
    document.body.appendChild(root);

    this.root = root;
    this.titleEl = titleEl;
    this.effectEl = effectEl;
    this.progressFill = progressFill;
  }

  update(scene: DisasterScene | null, reducedMotion = false): DisasterBannerView {
    const view = formatDisasterBanner(scene, this.fog);
    if (!this.root || !this.titleEl || !this.effectEl || !this.progressFill) return view;
    // The box pulses once a second in the warning, and stands still with the match.
    const pulsing = view.stage === "warning" && !reducedMotion;
    const playing = scene?.moving !== false;
    const key = `${view.visible}|${view.title}|${view.effect}|${view.progressPct}|${pulsing}|${playing}`;
    if (key === this.lastKey) return view;
    this.lastKey = key;

    this.root.style.display = view.visible ? "flex" : "none";
    this.root.style.animation = pulsing ? "fl-disaster-pulse 1s ease-in-out infinite" : "none";
    this.root.style.animationPlayState = playing ? "running" : "paused";
    if (!view.visible) return view;
    this.titleEl.textContent = view.title;
    this.effectEl.textContent = view.effect;
    this.effectEl.style.display = view.effect ? "block" : "none";
    this.progressFill.style.width = `${view.progressPct}%`;
    return view;
  }

  dispose(): void {
    this.root?.remove();
    this.ownedStyle?.remove();
    this.ownedStyle = null;
  }
}
