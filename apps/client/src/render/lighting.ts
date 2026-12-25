/**
 * Scene lighting: the sun and its shadow map, sky and fog, and the toon materials that read them.
 */
import { BIOMES, type BiomeId, LIGHT_RIG } from "@faultline/art-tokens";
import {
  Color,
  DirectionalLight,
  Fog,
  type PerspectiveCamera,
  type Scene,
  Vector3,
  type WebGPURenderer,
} from "three/webgpu";
import { LEVEL_HEIGHT, MAX_LEVEL } from "../terrain-mesh.ts";
import { fitShadow, lightBasis, type ShadowFit, type Vec3, type ViewRay } from "./shadow-fit.ts";
import {
  AutoShadows,
  SHADOW_MAP_SIZE,
  type ShadowLevel,
  type ShadowSetting,
  startingShadowLevel,
} from "./shadow-quality.ts";
import { biomeLight, type ToonLight } from "./toon-material.ts";

/** The tallest thing above the highest ground: a titan, or an aircraft's hover height. */
const HEADROOM = 7;
const AUTO_WINDOW_FRAMES = 120;

/** What the GPU calls itself; empty when the browser does not say. */
export function gpuName(renderer: WebGPURenderer): string {
  const backend = renderer.backend as unknown as {
    gl?: WebGL2RenderingContext;
    device?: { adapterInfo?: { vendor?: string; architecture?: string; description?: string } };
  };
  if (backend.gl) {
    const ext = backend.gl.getExtension("WEBGL_debug_renderer_info");
    return ext ? String(backend.gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
  }
  const info = backend.device?.adapterInfo;
  return info ? `${info.vendor ?? ""} ${info.architecture ?? ""} ${info.description ?? ""}` : "";
}

export class SceneLighting {
  readonly light: ToonLight;
  readonly sun: DirectionalLight;
  private readonly auto: AutoShadows;
  private setting: ShadowSetting;
  private applied: ShadowLevel | null = null;
  private readonly basis = lightBasis(LIGHT_RIG.sunAzimuthDeg, LIGHT_RIG.sunElevationDeg);
  private readonly ground: { width: number; depth: number; minY: number; maxY: number };
  private readonly corner = new Vector3();
  private readonly origin = new Vector3();

  constructor(
    scene: Scene,
    renderer: WebGPURenderer,
    biomeId: BiomeId,
    worldW: number,
    worldD: number,
    setting: ShadowSetting,
  ) {
    const biome = BIOMES[biomeId];
    scene.background = new Color(biome.sky);
    scene.fog = new Fog(biome.fog, 260, 620);
    this.light = biomeLight(biome);
    this.sun = new DirectionalLight(0xffffff, 1);
    scene.add(this.sun, this.sun.target);
    renderer.shadowMap.enabled = true;
    this.ground = { width: worldW, depth: worldD, minY: -LEVEL_HEIGHT, maxY: MAX_LEVEL * LEVEL_HEIGHT + HEADROOM };
    this.setting = setting;
    this.auto = new AutoShadows(startingShadowLevel(gpuName(renderer)));
    this.apply();
    this.place([0, 0, 0], [this.basis.toSun[0], this.basis.toSun[1], this.basis.toSun[2]]);
  }

  get level(): ShadowLevel {
    return this.setting === "auto" ? this.auto.level : this.setting;
  }

  setSetting(setting: ShadowSetting): void {
    if (setting === this.setting) return;
    this.setting = setting;
    this.auto.restart();
    this.apply();
  }

  /** Once per drawn frame, after the camera has moved. `intervals` feeds Auto. */
  update(camera: PerspectiveCamera, nowMs: number, intervals: (limit: number) => readonly number[]): void {
    if (this.setting === "auto" && this.auto.update(nowMs, () => intervals(AUTO_WINDOW_FRAMES))) this.apply();
    const level = this.level;
    if (level === "off") return;
    camera.updateMatrixWorld();
    this.fit(fitShadow(this.viewRays(camera), this.ground, this.basis, SHADOW_MAP_SIZE[level], camera.far));
  }

  private apply(): void {
    const level = this.level;
    if (level === this.applied) return;
    this.applied = level;
    this.sun.castShadow = level !== "off";
    if (level !== "off") this.sun.shadow.mapSize.set(SHADOW_MAP_SIZE[level], SHADOW_MAP_SIZE[level]);
  }

  private viewRays(camera: PerspectiveCamera): ViewRay[] {
    this.origin.setFromMatrixPosition(camera.matrixWorld);
    const rays: ViewRay[] = [];
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        const d = this.corner.set(x, y, 0.5).unproject(camera).sub(this.origin).normalize();
        rays.push({ origin: [this.origin.x, this.origin.y, this.origin.z], dir: [d.x, d.y, d.z] });
      }
    }
    return rays;
  }

  private place(target: Vec3, position: Vec3): void {
    this.sun.target.position.set(...target);
    this.sun.position.set(...position);
    this.sun.target.updateMatrixWorld();
  }

  private fit(f: ShadowFit): void {
    this.place(f.target, f.position);
    const shadow = this.sun.shadow;
    const cam = shadow.camera;
    cam.left = -f.halfWidth;
    cam.right = f.halfWidth;
    cam.top = f.halfHeight;
    cam.bottom = -f.halfHeight;
    cam.near = f.near;
    cam.far = f.far;
    cam.updateProjectionMatrix();
    // The pass draws back faces, so lit faces cannot shade themselves and only a little bias is needed.
    shadow.normalBias = Math.min(0.12, f.texel * 0.3);
    shadow.bias = -0.02 / f.far;
    shadow.radius = 1.5;
  }
}
