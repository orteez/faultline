/** "+250" rising from the spot where crystal paid out (the sim's `bounty` events). */
import { type Camera, Vector3 } from "three/webgpu";

export const BOUNTY_MS = 1600;
const MAX_POPUPS = 8;
const RISE_PX = 36;
/** The sim breaks a sweep slice by slice: payments this close together read as one. */
const MERGE_M = 8;
const MERGE_MS = 700;

export interface Popup {
  x: number;
  y: number;
  z: number;
  amount: number;
  born: number;
  el: HTMLElement | null;
}

export class BountyPopups {
  readonly live: Popup[] = [];
  private readonly at = new Vector3();

  /** Shows `amount` at a world position (m). */
  add(x: number, y: number, z: number, amount: number, now: number): void {
    const near = this.live.find((p) => now - p.born < MERGE_MS && Math.hypot(p.x - x, p.z - z) <= MERGE_M);
    if (near) {
      near.amount += amount;
      near.born = now;
      if (near.el) near.el.textContent = `+${near.amount}`;
      return;
    }
    if (this.live.length >= MAX_POPUPS) this.live.shift()?.el?.remove();
    this.live.push({ x, y, z, amount, born: now, el: makeLabel(amount) });
  }

  update(now: number, camera: Camera, reducedMotion: boolean): void {
    for (let i = this.live.length - 1; i >= 0; i--) {
      const p = this.live[i] as Popup;
      const age = (now - p.born) / BOUNTY_MS;
      if (age >= 1) {
        p.el?.remove();
        this.live.splice(i, 1);
        continue;
      }
      if (!p.el) continue;
      this.at.set(p.x, p.y, p.z).project(camera);
      const behind = this.at.z > 1;
      p.el.style.display = behind ? "none" : "block";
      const left = ((this.at.x + 1) / 2) * window.innerWidth;
      const top = ((1 - this.at.y) / 2) * window.innerHeight - (reducedMotion ? 0 : age * RISE_PX);
      p.el.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px) translate(-50%, -100%)`;
      p.el.style.opacity = String(Math.min(1, (1 - age) * 3));
    }
  }
}

function makeLabel(amount: number): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const el = document.createElement("div");
  el.className = "bounty-popup";
  el.textContent = `+${amount}`;
  Object.assign(el.style, {
    position: "fixed",
    left: "0",
    top: "0",
    zIndex: "18",
    pointerEvents: "none",
    font: "700 20px system-ui, sans-serif",
    color: "#ffd45e",
    textShadow: "0 0 3px #1a1206, 0 1px 3px #1a1206, 0 0 8px #1a1206",
  });
  document.body.appendChild(el);
  return el;
}
