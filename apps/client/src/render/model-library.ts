/**
 * The instanced meshes of the models in use: one per (model, LOD), made when an entity first needs it.
 *
 * Nothing here is waited for. Until a model arrives, or if it never does, `ready` says so and the caller draws
 * the procedural shape. Requests made before `start` are held, so loading begins after the match is playable.
 */
import { BIOMES, TOON_RAMPS } from "@faultline/art-tokens";
import { MAX_ENTITIES } from "@faultline/sim";
import { attribute, mix, vec3 } from "three/tsl";
import {
  type BufferGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  type Material,
  type Object3D,
} from "three/webgpu";
import { LOD_COUNT, type Lod, type ModelSpec } from "./model-table.ts";
import { biomeLight, type ToonLight, toonMaterial } from "./toon-material.ts";

export interface ModelMesh {
  readonly spec: ModelSpec;
  readonly mesh: InstancedMesh;
  readonly team: InstancedBufferAttribute;
  /** How white each instance is from a hit, 0..1. */
  readonly flash: InstancedBufferAttribute;
  /** Top of the model above the ground (m), at full height. */
  readonly top: number;
}

export interface ModelLibraryOptions {
  load: (file: string, lod: number) => Promise<BufferGeometry>;
  light?: ToonLight;
  /** Builds the mesh's shaders before it is first drawn. Failing only means they are built on first draw. */
  compile?: (mesh: InstancedMesh) => Promise<unknown>;
  capacity?: number;
}

export function modelMaterial(light: ToonLight, faction: ModelSpec["faction"]): Material {
  const material = toonMaterial(light, "unit", TOON_RAMPS[faction]);
  const paint = attribute("paint", "vec4");
  material.colorNode = mix(paint.rgb, attribute("teamColor", "vec3").mul(paint.r), paint.a);
  material.emissiveNode = vec3(attribute("hitFlash", "float"));
  return material;
}

export class ModelLibrary {
  /** Every mesh that has arrived, in arrival order. */
  readonly meshes: ModelMesh[] = [];
  private readonly parent: Object3D;
  private readonly opts: ModelLibraryOptions;
  private readonly light: ToonLight;
  private readonly materials = new Map<ModelSpec["faction"], Material>();
  /** Per model file and LOD: the mesh, or null while it loads and after it failed. */
  private readonly entries = new Map<string, (ModelMesh | null | undefined)[]>();
  private held: (() => void)[] | null = [];
  private disposed = false;

  constructor(parent: Object3D, opts: ModelLibraryOptions) {
    this.parent = parent;
    this.opts = opts;
    this.light = opts.light ?? biomeLight(BIOMES.canyon);
  }

  /** Lets loading begin. */
  start(): void {
    const held = this.held;
    this.held = null;
    for (const go of held ?? []) go();
  }

  /**
   * The mesh to draw `spec` with: the wanted LOD, else the nearest one that has arrived, else null. Asking
   * for a LOD that is not there yet requests it, once.
   */
  ready(spec: ModelSpec, lod: Lod): ModelMesh | null {
    let lods = this.entries.get(spec.file);
    if (!lods) {
      lods = new Array<ModelMesh | null | undefined>(LOD_COUNT);
      this.entries.set(spec.file, lods);
    }
    const wanted = lods[lod];
    if (wanted) return wanted;
    if (wanted === undefined) this.request(spec, lod, lods);
    for (let d = 1; d < LOD_COUNT; d++) {
      const other = lods[lod + d] ?? lods[lod - d];
      if (other) return other;
    }
    return null;
  }

  private request(spec: ModelSpec, lod: Lod, lods: (ModelMesh | null | undefined)[]): void {
    lods[lod] = null;
    const go = () => {
      this.load(spec, lod, lods).catch((err: unknown) => {
        console.warn(`model ${spec.file}_lod${lod} not loaded, keeping the placeholder shape`, err);
      });
    };
    if (this.held) this.held.push(go);
    else go();
  }

  private async load(spec: ModelSpec, lod: Lod, lods: (ModelMesh | null | undefined)[]): Promise<void> {
    const geometry = await this.opts.load(spec.file, lod);
    if (this.disposed) {
      geometry.dispose();
      return;
    }
    let material = this.materials.get(spec.faction);
    if (!material) {
      material = modelMaterial(this.light, spec.faction);
      this.materials.set(spec.faction, material);
    }
    const capacity = this.opts.capacity ?? MAX_ENTITIES;
    const team = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    geometry.setAttribute("teamColor", team);
    const flash = new InstancedBufferAttribute(new Float32Array(capacity), 1);
    geometry.setAttribute("hitFlash", flash);
    const mesh = new InstancedMesh(geometry, material, capacity);
    mesh.name = `model:${spec.file}_lod${lod}`;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    try {
      await this.opts.compile?.(mesh);
    } catch (err) {
      console.warn(`model ${mesh.name} not precompiled`, err);
    }
    if (this.disposed) {
      geometry.dispose();
      mesh.dispose();
      return;
    }
    mesh.count = 0;
    mesh.visible = false;
    this.parent.add(mesh);
    const top = (geometry.boundingBox?.max.y ?? 0) * spec.scale + spec.hover;
    const entry: ModelMesh = { spec, mesh, team, flash, top };
    lods[lod] = entry;
    this.meshes.push(entry);
  }

  dispose(): void {
    this.disposed = true;
    this.held = null;
    for (const { mesh } of this.meshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.meshes.length = 0;
    this.entries.clear();
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
  }
}
