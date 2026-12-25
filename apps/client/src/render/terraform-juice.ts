/**
 * Terraform juice v0 (FL-036): pooled dust puffs, tumbling earthy debris chunks,
 * and rejection red flashes.
 *
 * `TerraformParticleSim` is pure (three-free) so it can be unit-tested cleanly;
 * `TerraformJuice` wraps it with two `InstancedMesh`es (0 draws when idle).
 */
import { BIOMES, type BiomeId, hexToRgb, toLinear } from "@faultline/art-tokens";
import { TERRAFORM_RAMP_DELTA } from "@faultline/sim";
import {
  BoxGeometry,
  DodecahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  type MeshToonNodeMaterial,
  Quaternion,
  type Scene,
  Vector3,
} from "three/webgpu";
import { CELL_SIZE } from "../terrain-mesh.ts";
import { biomeLight, toonMaterial } from "./toon-material.ts";

export interface Particle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  vrx: number;
  vry: number;
  vrz: number;
  scale: number;
  age: number;
  life: number;
}

const MAX_DUST = 256;
const MAX_DEBRIS = 256;
const GRAVITY = -22;

/** Deterministic-ish lightweight visual LCG (client VFX only — never touches sim). */
function nextRand(state: { s: number }): number {
  state.s = (Math.imul(state.s, 1664525) + 1013904223) >>> 0;
  return state.s / 0x100000000;
}

export class TerraformParticleSim {
  readonly dust: Particle[] = [];
  readonly debris: Particle[] = [];
  private readonly rng = { s: 0x51a7f00d };

  /** Spawns dust puffs + debris chunks for a committed terraform edit at world `(wx, wy, wz)`. */
  emitEdit(wx: number, wy: number, wz: number, radiusCells: number, delta: number): void {
    const spread = Math.max(1, radiusCells + 0.5) * CELL_SIZE;
    const isRamp = delta === TERRAFORM_RAMP_DELTA;
    const dustCount = isRamp ? 10 : 16;
    const debrisCount = isRamp ? 6 : 12;

    for (let i = 0; i < dustCount; i++) {
      if (this.dust.length >= MAX_DUST) this.dust.shift();
      const angle = (i / dustCount) * Math.PI * 2 + (nextRand(this.rng) - 0.5) * 0.4;
      const dist = spread * (0.45 + nextRand(this.rng) * 0.55);
      const speed = (isRamp ? 1.8 : 2.6) + nextRand(this.rng) * 2.2;
      this.dust.push({
        x: wx + Math.cos(angle) * dist,
        y: wy + 0.2 + nextRand(this.rng) * 0.4,
        z: wz + Math.sin(angle) * dist,
        vx: Math.cos(angle) * speed,
        vy: (delta > 0 ? 3.2 : 2.0) + nextRand(this.rng) * 1.8,
        vz: Math.sin(angle) * speed,
        rx: nextRand(this.rng) * Math.PI,
        ry: nextRand(this.rng) * Math.PI,
        rz: 0,
        vrx: (nextRand(this.rng) - 0.5) * 2,
        vry: (nextRand(this.rng) - 0.5) * 2,
        vrz: 0,
        scale: 0.45 + nextRand(this.rng) * 0.45,
        age: 0,
        life: 0.55 + nextRand(this.rng) * 0.3,
      });
    }

    for (let i = 0; i < debrisCount; i++) {
      if (this.debris.length >= MAX_DEBRIS) this.debris.shift();
      const angle = nextRand(this.rng) * Math.PI * 2;
      const dist = spread * (0.15 + nextRand(this.rng) * 0.75);
      const horiz = (delta < 0 ? 2.2 : 3.4) + nextRand(this.rng) * 3.0;
      this.debris.push({
        x: wx + Math.cos(angle) * dist,
        y: wy + 0.3 + nextRand(this.rng) * 0.3,
        z: wz + Math.sin(angle) * dist,
        vx: Math.cos(angle) * horiz,
        vy: (delta > 0 ? 7.5 : delta < 0 ? 5.5 : 4.5) + nextRand(this.rng) * 3.5,
        vz: Math.sin(angle) * horiz,
        rx: nextRand(this.rng) * Math.PI,
        ry: nextRand(this.rng) * Math.PI,
        rz: nextRand(this.rng) * Math.PI,
        vrx: (nextRand(this.rng) - 0.5) * 10,
        vry: (nextRand(this.rng) - 0.5) * 10,
        vrz: (nextRand(this.rng) - 0.5) * 10,
        scale: 0.22 + nextRand(this.rng) * 0.26,
        age: 0,
        life: 0.65 + nextRand(this.rng) * 0.3,
      });
    }
  }

  clear(): void {
    this.dust.length = 0;
    this.debris.length = 0;
  }

  /** Advance particles by `dt` seconds. `groundAt(x, z)` returns ground Y for debris bounce. */
  update(dt: number, groundAt: (x: number, z: number) => number): void {
    const drag = Math.exp(-3.2 * dt);
    for (let i = this.dust.length - 1; i >= 0; i--) {
      const p = this.dust[i] as Particle;
      p.age += dt;
      if (p.age >= p.life) {
        this.dust.splice(i, 1);
        continue;
      }
      p.vx *= drag;
      p.vz *= drag;
      p.vy *= Math.exp(-1.8 * dt);
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.rx += p.vrx * dt;
      p.ry += p.vry * dt;
    }

    for (let i = this.debris.length - 1; i >= 0; i--) {
      const p = this.debris[i] as Particle;
      p.age += dt;
      if (p.age >= p.life) {
        this.debris.splice(i, 1);
        continue;
      }
      p.vy += GRAVITY * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.rx += p.vrx * dt;
      p.ry += p.vry * dt;
      p.rz += p.vrz * dt;
      const g = groundAt(p.x, p.z) + p.scale * 0.4;
      if (p.y < g) {
        p.y = g;
        p.vy = -p.vy * 0.32;
        p.vx *= 0.65;
        p.vz *= 0.65;
      }
    }
  }
}

interface Flash {
  mesh: Mesh;
  mat: MeshBasicNodeMaterial;
  age: number;
  life: number;
}

export class TerraformJuice {
  readonly sim = new TerraformParticleSim();
  private readonly scene: Scene;
  private readonly dustMesh: InstancedMesh;
  private readonly debrisMesh: InstancedMesh;
  private readonly dustMat: MeshBasicNodeMaterial;
  private readonly debrisMat: MeshToonNodeMaterial;
  private readonly flashes: Flash[] = [];
  private readonly m = new Matrix4();
  private readonly pos = new Vector3();
  private readonly quat = new Quaternion();
  private readonly scl = new Vector3();
  private readonly upAxis = new Vector3(0, 1, 0);
  private readonly xAxis = new Vector3(1, 0, 0);
  private readonly qTmp = new Quaternion();

  constructor(scene: Scene, biome: BiomeId = "canyon") {
    this.scene = scene;
    const dug = toLinear(hexToRgb(BIOMES[biome].dugEarth));
    this.dustMat = new MeshBasicNodeMaterial({
      color: 0xdccab2,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
    });
    this.debrisMat = toonMaterial(biomeLight(BIOMES[biome]), "terrain");
    this.debrisMat.color.setRGB(dug[0], dug[1], dug[2]);

    this.dustMesh = new InstancedMesh(new DodecahedronGeometry(0.65, 0), this.dustMat, MAX_DUST);
    this.dustMesh.count = 0;
    this.dustMesh.visible = false;
    this.dustMesh.frustumCulled = false;

    this.debrisMesh = new InstancedMesh(new BoxGeometry(0.6, 0.45, 0.5), this.debrisMat, MAX_DEBRIS);
    this.debrisMesh.count = 0;
    this.debrisMesh.visible = false;
    this.debrisMesh.frustumCulled = false;

    scene.add(this.dustMesh, this.debrisMesh);
  }

  /** Trigger visual feedback for a terraform event (particles on ok, red flash on rejection). */
  onTerraform(wx: number, wy: number, wz: number, radiusCells: number, delta: number, ok: boolean): void {
    if (ok) {
      this.sim.emitEdit(wx, wy, wz, radiusCells, delta);
      this.spawnFlash(wx, wy, wz, radiusCells, true);
    } else {
      this.spawnFlash(wx, wy, wz, radiusCells, false);
    }
  }

  private spawnFlash(wx: number, wy: number, wz: number, radiusCells: number, ok: boolean): void {
    const side = (radiusCells * 2 + 1) * CELL_SIZE + 0.25;
    const mat = new MeshBasicNodeMaterial({
      color: ok ? 0xffe8a3 : 0xff2b2b,
      transparent: true,
      opacity: ok ? 0.45 : 0.72,
      depthWrite: false,
    });
    const mesh = new Mesh(new BoxGeometry(side, ok ? 0.3 : 2.2, side), mat);
    mesh.position.set(wx, wy + (ok ? 0.2 : 1.0), wz);
    this.scene.add(mesh);
    this.flashes.push({ mesh, mat, age: 0, life: ok ? 0.35 : 0.55 });
  }

  update(dt: number, groundAt: (x: number, z: number) => number): void {
    this.sim.update(dt, groundAt);
    this.uploadDust();
    this.uploadDebris();

    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i] as Flash;
      f.age += dt;
      const t = Math.min(1, f.age / f.life);
      f.mat.opacity = Math.max(0, (1 - t) * 0.7);
      if (f.age >= f.life) {
        this.scene.remove(f.mesh);
        f.mesh.geometry.dispose();
        f.mat.dispose();
        this.flashes.splice(i, 1);
      }
    }
  }

  /** Drops every particle and flash. */
  clear(): void {
    this.sim.clear();
    this.uploadDust();
    this.uploadDebris();
    for (const f of this.flashes.splice(0)) {
      this.scene.remove(f.mesh);
      f.mesh.geometry.dispose();
      f.mat.dispose();
    }
  }

  private uploadDust(): void {
    const list = this.sim.dust;
    const n = list.length;
    this.dustMesh.count = n;
    this.dustMesh.visible = n > 0;
    if (n === 0) return;
    for (let i = 0; i < n; i++) {
      const p = list[i] as Particle;
      const t = p.age / p.life;
      // Puff grows rapidly then shrinks out at the end.
      const s = p.scale * (t < 0.25 ? 0.5 + t * 4 : Math.max(0.01, (1 - t) * 2.0));
      this.pos.set(p.x, p.y, p.z);
      this.quat.setFromAxisAngle(this.upAxis, p.ry);
      this.scl.set(s, s * 0.75, s);
      this.m.compose(this.pos, this.quat, this.scl);
      this.dustMesh.setMatrixAt(i, this.m);
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
  }

  private uploadDebris(): void {
    const list = this.sim.debris;
    const n = list.length;
    this.debrisMesh.count = n;
    this.debrisMesh.visible = n > 0;
    if (n === 0) return;
    for (let i = 0; i < n; i++) {
      const p = list[i] as Particle;
      const t = p.age / p.life;
      const s = p.scale * (t > 0.7 ? Math.max(0.01, (1 - t) / 0.3) : 1);
      this.pos.set(p.x, p.y, p.z);
      this.quat.setFromAxisAngle(this.upAxis, p.ry);
      this.qTmp.setFromAxisAngle(this.xAxis, p.rx);
      this.quat.multiply(this.qTmp);
      this.scl.set(s, s, s);
      this.m.compose(this.pos, this.quat, this.scl);
      this.debrisMesh.setMatrixAt(i, this.m);
    }
    this.debrisMesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.dustMesh.removeFromParent();
    this.dustMesh.geometry.dispose();
    this.dustMat.dispose();
    this.debrisMesh.removeFromParent();
    this.debrisMesh.geometry.dispose();
    this.debrisMat.dispose();
    for (const f of this.flashes) {
      f.mesh.removeFromParent();
      f.mesh.geometry.dispose();
      f.mat.dispose();
    }
    this.flashes.length = 0;
  }
}
