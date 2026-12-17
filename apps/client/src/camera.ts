import type { PerspectiveCamera } from "three/webgpu";

/**
 * RTS camera (FL-029): WASD / arrows / screen-edge / middle-drag pan, wheel zoom with three snap levels
 * (pitch fixed per level for height readability, eased between levels), optional Q/E 45° rotate snaps,
 * map bounds, pan speed proportional to zoom distance, and settings persisted to localStorage.
 *
 * The maths is exported as pure functions so it can be unit-tested without a DOM.
 */

// ------------------------------------------------------------------ pure maths

export interface ZoomLevel {
  /** Distance from the look-at target, metres. */
  readonly distance: number;
  /** Elevation angle above the ground plane, radians. */
  readonly pitch: number;
}

/** Close (tactical), default, far (strategic). Steeper when closer so cliffs stay readable. */
export const ZOOM_LEVELS: readonly ZoomLevel[] = [
  { distance: 45, pitch: 1.1 },
  { distance: 95, pitch: 0.95 },
  { distance: 190, pitch: 0.85 },
];
export const DEFAULT_ZOOM_LEVEL = 1;
/** Base pan speed in metres per second per metre of camera distance (× settings.panSpeed). */
export const PAN_SPEED_PER_DISTANCE = 1.1;
/** Exponential easing rate (1/s) for zoom and rotation. */
export const EASE_RATE = 12;

export function clampZoomLevel(level: number): number {
  return Math.min(ZOOM_LEVELS.length - 1, Math.max(0, Math.round(level)));
}

/** Pose at a continuous zoom value in [0, ZOOM_LEVELS.length - 1] (linear between snap levels). */
export function zoomPose(zoom: number): ZoomLevel {
  const max = ZOOM_LEVELS.length - 1;
  const z = Math.min(max, Math.max(0, zoom));
  const i = Math.min(max - 1, Math.floor(z));
  const t = z - i;
  const a = ZOOM_LEVELS[i];
  const b = ZOOM_LEVELS[i + 1];
  return { distance: a.distance + (b.distance - a.distance) * t, pitch: a.pitch + (b.pitch - a.pitch) * t };
}

/** Frame-rate independent exponential approach of `current` toward `target`. */
export function ease(current: number, target: number, dt: number, rate = EASE_RATE): number {
  const next = target + (current - target) * Math.exp(-rate * dt);
  return Math.abs(next - target) < 1e-4 ? target : next;
}

/** Clamp the look-at target to the map rectangle [0,w]×[0,h]. */
export function clampTarget(x: number, z: number, w: number, h: number): [number, number] {
  return [Math.min(w, Math.max(0, x)), Math.min(h, Math.max(0, z))];
}

/** Pan speed in m/s: proportional to camera distance so the screen-space speed is constant across zooms. */
export function panSpeed(distance: number, multiplier: number): number {
  return distance * PAN_SPEED_PER_DISTANCE * multiplier;
}

/**
 * World-space pan delta for a screen-space direction (fx right, fz down/backward), rotated by yaw and
 * normalised so diagonals are not faster.
 */
export function panDelta(fx: number, fz: number, yaw: number, speed: number, dt: number): [number, number] {
  if (fx === 0 && fz === 0) return [0, 0];
  const len = Math.hypot(fx, fz);
  const s = Math.sin(yaw);
  const c = Math.cos(yaw);
  return [((fx * c + fz * s) / len) * speed * dt, ((-fx * s + fz * c) / len) * speed * dt];
}

/** Edge-pan direction for a pointer at (x, y) inside a w×h viewport; 0 when not within `margin` px of an edge. */
export function edgeDirection(x: number, y: number, w: number, h: number, margin: number): [number, number] {
  if (x < 0 || y < 0 || x > w || y > h) return [0, 0];
  const fx = x < margin ? -1 : x > w - margin ? 1 : 0;
  const fz = y < margin ? -1 : y > h - margin ? 1 : 0;
  return [fx, fz];
}

/** Metres on the ground (at the target) per screen pixel, for grab-style middle-drag panning. */
export function metresPerPixel(distance: number, fovDeg: number, viewportHeightPx: number): number {
  return (2 * distance * Math.tan((fovDeg * Math.PI) / 360)) / Math.max(1, viewportHeightPx);
}

/** Camera position for a target, yaw, and pose. */
export function cameraPosition(tx: number, tz: number, yaw: number, pose: ZoomLevel): [number, number, number] {
  const horiz = Math.cos(pose.pitch) * pose.distance;
  return [tx + Math.sin(yaw) * horiz, Math.sin(pose.pitch) * pose.distance, tz + Math.cos(yaw) * horiz];
}

// ------------------------------------------------------------------ settings

export interface CameraSettings {
  /** Pan speed multiplier (0.25–3). */
  panSpeed: number;
  edgePan: boolean;
  /** Edge-pan band in CSS px. */
  edgeMargin: number;
  /** Q/E rotate in 45° snaps (off by default, EXPERIENCE §3). */
  rotateSnaps: boolean;
  /** Last zoom level (0..2). */
  zoomLevel: number;
  /** Disables camera nudge / screen shake (FL-036, EXPERIENCE §5). */
  reducedMotion: boolean;
}

export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

export const DEFAULT_CAMERA_SETTINGS: Readonly<CameraSettings> = {
  panSpeed: 1,
  edgePan: true,
  edgeMargin: 12,
  rotateSnaps: false,
  zoomLevel: DEFAULT_ZOOM_LEVEL,
  reducedMotion: false,
};
export const CAMERA_SETTINGS_KEY = "faultline.camera.v1";

/** Minimal Storage subset so tests can pass a fake. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function num(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

/** Validates/clamps a parsed settings object, filling gaps with defaults. */
export function sanitizeCameraSettings(raw: unknown): CameraSettings {
  const d = DEFAULT_CAMERA_SETTINGS;
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    panSpeed: num(r.panSpeed, 0.25, 3, d.panSpeed),
    edgePan: typeof r.edgePan === "boolean" ? r.edgePan : d.edgePan,
    edgeMargin: Math.round(num(r.edgeMargin, 2, 64, d.edgeMargin)),
    rotateSnaps: typeof r.rotateSnaps === "boolean" ? r.rotateSnaps : d.rotateSnaps,
    zoomLevel: clampZoomLevel(num(r.zoomLevel, 0, ZOOM_LEVELS.length - 1, d.zoomLevel)),
    reducedMotion: typeof r.reducedMotion === "boolean" ? r.reducedMotion : prefersReducedMotion(),
  };
}

export function loadCameraSettings(store: KeyValueStore | undefined): CameraSettings {
  try {
    const s = store?.getItem(CAMERA_SETTINGS_KEY);
    return sanitizeCameraSettings(s ? JSON.parse(s) : {});
  } catch {
    return sanitizeCameraSettings({});
  }
}

export function saveCameraSettings(store: KeyValueStore | undefined, settings: CameraSettings): void {
  try {
    store?.setItem(CAMERA_SETTINGS_KEY, JSON.stringify(sanitizeCameraSettings(settings)));
  } catch {
    // Storage full / disabled (private mode, sandboxed iframe): settings just don't persist.
  }
}

function defaultStore(): KeyValueStore | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Pure damped camera nudge state (FL-036); disabled when reducedMotion is true. */
export class CameraNudge {
  offsetX = 0;
  offsetY = 0;
  offsetZ = 0;
  private phase = 0;
  private amp = 0;
  private dirX = 0;
  private dirZ = 0;

  /** Trigger a short damped camera kick (metres). Ignored when `reducedMotion` is true. */
  trigger(intensity: number, reducedMotion: boolean, dirX = 0, dirZ = 0): void {
    if (reducedMotion || intensity <= 0) return;
    this.amp = Math.min(2.0, Math.max(this.amp, intensity));
    this.phase = 0;
    const len = Math.hypot(dirX, dirZ);
    this.dirX = len > 1e-4 ? dirX / len : 0;
    this.dirZ = len > 1e-4 ? dirZ / len : 0;
  }

  /** Advance the damped impulse by `dt` seconds. */
  update(dt: number, reducedMotion: boolean): void {
    if (reducedMotion || this.amp < 1e-3) {
      this.amp = 0;
      this.offsetX = 0;
      this.offsetY = 0;
      this.offsetZ = 0;
      return;
    }
    this.phase += dt * 42;
    this.amp *= Math.exp(-14 * dt);
    const wave = Math.sin(this.phase);
    this.offsetY = -this.amp * Math.cos(this.phase * 0.5);
    this.offsetX = this.amp * 0.45 * wave * (this.dirX || 0.7);
    this.offsetZ = this.amp * 0.45 * wave * (this.dirZ || 0.7);
  }
}

// ------------------------------------------------------------------ controller

const PAN_KEYS: Record<string, [number, number]> = {
  KeyW: [0, -1],
  ArrowUp: [0, -1],
  KeyS: [0, 1],
  ArrowDown: [0, 1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
};

export class RtsCamera {
  targetX: number;
  targetZ: number;
  yaw = 0;
  /** Continuous zoom (eases toward `zoomTarget`). */
  zoom: number;
  zoomTarget: number;
  settings: CameraSettings;
  readonly nudgeState = new CameraNudge();
  private yawTarget = 0;
  private readonly keys = new Set<string>();
  private mouseX = -1;
  private mouseY = -1;
  private dragging = false;
  private readonly camera: PerspectiveCamera;
  private readonly el: HTMLElement;
  private readonly bounds: { w: number; h: number };
  private readonly store: KeyValueStore | undefined;

  constructor(
    camera: PerspectiveCamera,
    el: HTMLElement,
    worldW: number,
    worldH: number,
    store: KeyValueStore | undefined = defaultStore(),
  ) {
    this.camera = camera;
    this.el = el;
    this.bounds = { w: worldW, h: worldH };
    this.store = store;
    this.settings = loadCameraSettings(store);
    this.zoom = this.settings.zoomLevel;
    this.zoomTarget = this.settings.zoomLevel;
    this.targetX = worldW / 2;
    this.targetZ = worldH / 2;

    window.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
      this.keys.add(e.code);
      if (this.settings.rotateSnaps && !e.repeat && (e.code === "KeyQ" || e.code === "KeyE"))
        this.yawTarget += (e.code === "KeyQ" ? 1 : -1) * (Math.PI / 4);
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    window.addEventListener("blur", () => this.keys.clear());
    el.addEventListener("pointermove", (e) => {
      if (this.dragging) {
        // Grab-style: the ground under the cursor follows the cursor.
        const mpp = metresPerPixel(this.distance, this.camera.fov, el.clientHeight);
        const [dx, dz] = panDelta(-e.movementX, -e.movementY, this.yaw, mpp, 1);
        const len = Math.hypot(e.movementX, e.movementY);
        this.moveTarget(dx * len, dz * len);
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
        this.dragging = true;
        el.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
    });
    el.addEventListener("pointerup", (e) => {
      if (e.button === 1) this.dragging = false;
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (e.deltaY === 0) return;
        this.setZoomLevel(this.zoomTarget + Math.sign(e.deltaY));
      },
      { passive: false },
    );
  }

  /** Current distance from the target (metres). */
  get distance(): number {
    return zoomPose(this.zoom).distance;
  }

  get zoomLevel(): number {
    return this.zoomTarget;
  }

  setZoomLevel(level: number): void {
    const l = clampZoomLevel(level);
    if (l === this.zoomTarget) return;
    this.zoomTarget = l;
    this.updateSettings({ zoomLevel: l });
  }

  updateSettings(patch: Partial<CameraSettings>): void {
    this.settings = sanitizeCameraSettings({ ...this.settings, ...patch });
    saveCameraSettings(this.store, this.settings);
  }

  /** Trigger a short camera nudge (disabled automatically when `settings.reducedMotion` is true). */
  nudge(intensity: number, worldX?: number, worldZ?: number): void {
    const dx = worldX !== undefined ? worldX - this.targetX : 0;
    const dz = worldZ !== undefined ? worldZ - this.targetZ : 0;
    this.nudgeState.trigger(intensity, this.settings.reducedMotion, dx, dz);
  }

  /** Centre the camera on a world point (clamped to the map). */
  centerOn(x: number, z: number): void {
    [this.targetX, this.targetZ] = clampTarget(x, z, this.bounds.w, this.bounds.h);
  }

  private moveTarget(dx: number, dz: number): void {
    this.centerOn(this.targetX + dx, this.targetZ + dz);
  }

  update(dt: number): void {
    let fx = 0;
    let fz = 0;
    for (const code of this.keys) {
      const d = PAN_KEYS[code];
      if (d) {
        fx += d[0];
        fz += d[1];
      }
    }
    if (this.settings.edgePan && this.mouseX >= 0 && !this.dragging) {
      const r = this.el.getBoundingClientRect();
      const [ex, ez] = edgeDirection(
        this.mouseX - r.left,
        this.mouseY - r.top,
        r.width,
        r.height,
        this.settings.edgeMargin,
      );
      fx += ex;
      fz += ez;
    }
    fx = Math.sign(fx);
    fz = Math.sign(fz);
    this.zoom = ease(this.zoom, this.zoomTarget, dt);
    this.yaw = ease(this.yaw, this.yawTarget, dt);
    this.nudgeState.update(dt, this.settings.reducedMotion);
    const [dx, dz] = panDelta(fx, fz, this.yaw, panSpeed(this.distance, this.settings.panSpeed), dt);
    if (dx !== 0 || dz !== 0) this.moveTarget(dx, dz);
    const [px, py, pz] = cameraPosition(this.targetX, this.targetZ, this.yaw, zoomPose(this.zoom));
    const nx = this.nudgeState.offsetX;
    const ny = this.nudgeState.offsetY;
    const nz = this.nudgeState.offsetZ;
    this.camera.position.set(px + nx, py + ny, pz + nz);
    this.camera.lookAt(this.targetX + nx * 0.5, 4 + ny * 0.5, this.targetZ + nz * 0.5);
  }
}
