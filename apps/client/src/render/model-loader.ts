/** Fetches and decodes one model. `GLTFLoader` and the meshopt decoder are loaded on first use. */
import type { BufferGeometry, Mesh, Object3D } from "three/webgpu";
import { bakeModelGeometry } from "./model-geometry.ts";

/** Hashed URLs of every unit and building model, relative to the build's base; fetched only when asked for. */
const URLS = import.meta.glob<string>("../../../../assets/placeholders/{units,buildings}/*.glb", {
  query: "?url&no-inline",
  import: "default",
  eager: true,
});

export function modelUrl(file: string, lod: number): string | undefined {
  return URLS[`../../../../assets/placeholders/${file}_lod${lod}.glb`];
}

async function createGltfLoader() {
  const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
    import("three/addons/loaders/GLTFLoader.js"),
    import("three/addons/libs/meshopt_decoder.module.js"),
  ]);
  return new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
}

let loader: ReturnType<typeof createGltfLoader> | undefined;

export async function loadModel(file: string, lod: number): Promise<BufferGeometry> {
  const url = modelUrl(file, lod);
  if (!url) throw new Error(`no model file ${file}_lod${lod}`);
  loader ??= createGltfLoader();
  const gltf = await (await loader).loadAsync(url);
  gltf.scene.updateMatrixWorld(true);
  const meshes: Mesh[] = [];
  gltf.scene.traverse((o: Object3D) => {
    if ((o as Mesh).isMesh) meshes.push(o as Mesh);
  });
  try {
    // One mesh, one material per file (asset pipeline contract): one instanced draw per model.
    if (meshes.length !== 1) throw new Error(`${file}_lod${lod}: expected one mesh, got ${meshes.length}`);
    const mesh = meshes[0] as Mesh;
    return bakeModelGeometry(mesh.geometry, mesh.matrixWorld);
  } finally {
    for (const m of meshes) {
      m.geometry.dispose();
      for (const material of [m.material].flat()) material.dispose();
    }
  }
}
