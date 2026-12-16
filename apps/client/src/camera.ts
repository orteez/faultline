import type { PerspectiveCamera } from "three/webgpu";

/** RTS camera: WASD/arrow + edge pan, wheel zoom, middle-drag rotate. */
export class RtsCamera {
  targetX: number;
  targetZ: number;
  yaw = 0;
  pitch = 0.95;
  distance = 90;
  readonly minDistance = 18;
  readonly maxDistance = 260;
  edgePan = true;
  private readonly keys = new Set<string>();
  private mouseX = -1;
  private mouseY = -1;
  private rotating = false;
  private readonly camera: PerspectiveCamera;
  private readonly el: HTMLElement;
  private readonly bounds: { w: number; h: number };

  constructor(camera: PerspectiveCamera, el: HTMLElement, worldW: number, worldH: number) {
    this.camera = camera;
    this.el = el;
    this.bounds = { w: worldW, h: worldH };
    this.targetX = worldW / 2;
    this.targetZ = worldH / 2;

    window.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLInputElement) return;
      this.keys.add(e.code);
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    window.addEventListener("blur", () => this.keys.clear());
    el.addEventListener("pointermove", (e) => {
      if (this.rotating) {
        this.yaw -= e.movementX * 0.005;
        this.pitch = Math.min(1.4, Math.max(0.45, this.pitch - e.movementY * 0.003));
      }
      this.mouseX = e.clientX;
      this.mouseY = e.clientY;
    });
    el.addEventListener("pointerleave", () => {
      this.mouseX = -1;
      this.mouseY = -1;
    });
    el.addEventListener("pointerdown", (e) => {
      if (e.button === 1) {
        this.rotating = true;
        el.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
    });
    el.addEventListener("pointerup", (e) => {
      if (e.button === 1) this.rotating = false;
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 200) * 0.0015);
        this.distance = Math.min(this.maxDistance, Math.max(this.minDistance, this.distance * factor));
      },
      { passive: false },
    );
  }

  update(dt: number): void {
    let fx = 0;
    let fz = 0;
    const k = this.keys;
    if (k.has("KeyW") || k.has("ArrowUp")) fz -= 1;
    if (k.has("KeyS") || k.has("ArrowDown")) fz += 1;
    if (k.has("KeyA") || k.has("ArrowLeft")) fx -= 1;
    if (k.has("KeyD") || k.has("ArrowRight")) fx += 1;
    if (this.edgePan && this.mouseX >= 0 && !this.rotating) {
      const m = 12;
      const r = this.el.getBoundingClientRect();
      if (this.mouseX < r.left + m) fx -= 1;
      if (this.mouseX > r.right - m) fx += 1;
      if (this.mouseY < r.top + m) fz -= 1;
      if (this.mouseY > r.bottom - m) fz += 1;
    }
    if (fx !== 0 || fz !== 0) {
      const speed = this.distance * 1.1 * dt;
      const len = Math.hypot(fx, fz);
      const s = Math.sin(this.yaw);
      const c = Math.cos(this.yaw);
      const dx = (fx * c + fz * s) / len;
      const dz = (-fx * s + fz * c) / len;
      this.targetX = Math.min(this.bounds.w, Math.max(0, this.targetX + dx * speed));
      this.targetZ = Math.min(this.bounds.h, Math.max(0, this.targetZ + dz * speed));
    }
    const horiz = Math.cos(this.pitch) * this.distance;
    this.camera.position.set(
      this.targetX + Math.sin(this.yaw) * horiz,
      Math.sin(this.pitch) * this.distance,
      this.targetZ + Math.cos(this.yaw) * horiz,
    );
    this.camera.lookAt(this.targetX, 4, this.targetZ);
  }
}
