import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { Mesh } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { bakeModelGeometry } from "../src/render/model-geometry.ts";
import { modelUrl } from "../src/render/model-loader.ts";
import { BUILDING_MODELS, LOD_COUNT, type ModelSpec, UNIT_MODELS } from "../src/render/model-table.ts";

const ASSETS = resolve(import.meta.dirname, "../../../assets/placeholders");
const SPECS = [UNIT_MODELS, BUILDING_MODELS.vanguard, BUILDING_MODELS.verdant]
  .flatMap((t) => Object.values(t))
  .filter((s): s is ModelSpec => s !== null);

async function bake(file: string) {
  const bytes = readFileSync(resolve(ASSETS, file));
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    "",
  );
  gltf.scene.updateMatrixWorld(true);
  const meshes: Mesh[] = [];
  gltf.scene.traverse((o) => {
    if ((o as unknown as Mesh).isMesh) meshes.push(o as unknown as Mesh);
  });
  expect(meshes, file).toHaveLength(1);
  const mesh = meshes[0] as Mesh;
  return bakeModelGeometry(mesh.geometry, mesh.matrixWorld);
}

describe("shipped models", () => {
  it("has a URL for every LOD of every mapped model", () => {
    for (const s of SPECS)
      for (let l = 0; l < LOD_COUNT; l++) expect(modelUrl(s.file, l), `${s.file} ${l}`).toBeTruthy();
    expect(modelUrl("units/nothing", 0)).toBeUndefined();
  });

  it("decodes every file into one mesh, standing on the ground, with a team mask and grey team paint", async () => {
    for (const s of SPECS) {
      for (let l = 0; l < LOD_COUNT; l++) {
        const file = `${s.file}_lod${l}.glb`;
        const g = await bake(file);
        const paint = g.getAttribute("paint");
        let team = 0;
        for (let i = 0; i < paint.count; i++) {
          if (paint.getW(i) !== 1) continue;
          team++;
          // Grey, so that the owner's colour is all the hue there is.
          expect(paint.getX(i)).toBe(paint.getZ(i));
          expect(paint.getX(i)).toBeGreaterThan(0.1);
        }
        expect(team, file).toBeGreaterThan(0);
        const box = g.boundingBox;
        expect(box?.min.y, file).toBeGreaterThan(-0.5);
        expect(box?.max.y, file).toBeGreaterThan(0.5);
        g.dispose();
      }
    }
  }, 60_000);
});
