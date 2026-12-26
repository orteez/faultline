# ADR-0007: Rendering with three.js WebGPURenderer, TSL toon shading and instanced draws

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0008](0008-heightfield-terrain-and-terraform-transactions.md), [ADR-0015](0015-performance-budgets-quality-tiers.md), [ADR-0016](0016-asset-pipeline-progressive-loading.md)

## Context

The art direction is stylized toon: soft toon ramp, rim light, gradient textures, thin
team-colored outline on selected units, colored cliff strata, bright VFX, gentle bloom,
tilt-shift at max zoom. Targets: 60 fps on a 2020 integrated GPU (Intel Iris Xe / UHD
620 class) with 200 visible units + terrain + VFX; 144 Hz on desktop GPUs. WebGPU is
available in Chrome/Edge and Safari 26+, partial in Firefox; WebGL2 is universal. Shell
JS must stay < 200 KB gz (ADR-0015), so the renderer must code-split.

## Decision

**three.js `WebGPURenderer` (import from `three/webgpu`) with its built-in WebGL2
backend fallback; all materials written in TSL (three.js Shading Language) so one shader
source compiles to WGSL and GLSL.** No hand-written GLSL/WGSL except via TSL `wgslFn`
escape hatches reviewed per case.

```ts
const renderer = new WebGPURenderer({ antialias: tier >= Tier.Med, forceWebGL: qs.has("gl") });
await renderer.init();                     // picks WebGPU, falls back to WebGL2
telemetry.backend = renderer.backend.isWebGPUBackend ? "webgpu" : "webgl2";
```

Pin three.js to an exact minor (`three@0.17x.y`); upgrades are deliberate PRs with a
visual-diff run, because the WebGPU path still changes between releases.

**Units: instancing, one draw per (unit type × LOD).** Each unit type is an
`InstancedMesh` per LOD level (3 LODs, 1.5–3k / ~800 / ~250 tris) with capacity sized to
pop caps. Per-instance attributes from the render snapshot: matrix, team color index,
`hpPermille`, anim phase, flags (selected, damaged flash). Animation: rigid part
hierarchies + vertex-shader procedural motion (bob, recoil, tread scroll) — **no
skinned meshes** in v1 (skinning breaks instancing). Selection outline: inverted-hull
second pass for selected instances only (separate small instanced draw).

**Toon shading (TSL).** `toonMaterial(faction)`: N·L → 1D ramp texture lookup (4 bands,
per-faction ramp in the atlas), sky-tinted hemispheric ambient, Fresnel rim light, team
color mask channel (≥ 30% coverage enforced by art review), shared gradient atlas per
faction (one 512×512 KTX2). Shadows: one directional cascaded shadow map, tiered.

**Terrain: one mesh per 16×16-cell chunk** (ADR-0008). Tops are 2 m quads at discrete
height levels; cliffs are vertical wall quads between levels with a strata texture
sampled by world height (colored bands); ramps are sloped quads. "Freshly dug" tint uses
a per-cell `editedAt` byte uploaded in a 256×256 R8 data texture. A dirty chunk is
re-meshed in a **mesher worker** (separate from the sim worker) from the chunk heights
and returned as transferable vertex/index buffers; the main thread only swaps
`BufferAttribute`s. Budget: ≤ 4 chunk uploads per frame; a 30-chunk ultimate spreads
across frames during its telegraph (pre-meshed from the staged edit, ADR-0008).
Water: separate per-chunk surface mesh, stylized cyan TSL material with scrolling normals.
Distant chunks (tier-dependent) use a merged 2×2-cell-decimated mesh.

**Draw-call and triangle budget (1v1 cap, all visible):**

| Item | Draw calls | Triangles |
| --- | --- | --- |
| Terrain chunks (visible ~60–100) | ≤ 100 | ≤ 250k |
| Units (≈ 16 types × 3 LODs) | ≤ 50 | ≤ 300k |
| Buildings/props (instanced) | ≤ 60 | ≤ 200k |
| VFX (instanced billboards, ≤ 4 systems) | ≤ 20 | — |
| UI overlays, decals, health bars (1 instanced draw) | ≤ 20 | — |
| **Total** | **≤ 250** | **≤ 750k** |

> The tier table below is superseded by [ADR-0040](0040-graphics-quality-tiers-one-ladder.md) §1, which says what each tier draws.

**Quality tiers** (selected at startup from GPU tier probe + 3 s frame-time sample,
adjusted at runtime; full policy in ADR-0015):

| Feature | Low | Med | High | Ultra |
| --- | --- | --- | --- | --- |
| Render scale | 0.75 | 0.9 | 1.0 | 1.0 (DPR ≤ 2) |
| Shadows | none (blob decals) | 1 cascade 1024 | 2 cascades 2048 | 3 cascades 2048 |
| MSAA | off (FXAA) | 4× | 4× | 4× |
| Bloom / tilt-shift | off / off | half-res / off | on / on | on / on |
| Particle cap | 1,000 | 3,000 | 6,000 | 10,000 |
| LOD distances | ×0.6 | ×0.8 | ×1.0 | ×1.3 |
| Terrain far decimation | from 64 m | from 96 m | from 160 m | off |

**Readability rules baked into the renderer:** health bars and team outlines are
drawn after post-processing (never hidden by bloom or ultimates); VFX alpha is clamped
over unit silhouettes; colorblind team palettes are uniforms (no asset swaps).

## Alternatives considered

1. **three.js `WebGLRenderer` only.** *Rejected:* misses WebGPU's lower CPU
   draw overhead and compute; but kept implicitly as the fallback backend.
2. **Babylon.js.** *Rejected:* larger bundle (~2× three core), team experience is in
   three; Babylon's WebGPU is mature but not decisive for a stylized look.
3. **PlayCanvas.** *Rejected:* engine-editor workflow and bundle size; we want code-first.
4. **Raw WebGPU + custom WebGL2 path.** *Rejected:* two renderers to maintain; months of
   work three.js already did.
5. **GLSL `ShaderMaterial`.** *Rejected:* does not run on the WebGPU backend; TSL
   compiles to both.
6. **Skinned animation (GPU skinning, baked VAT).** *Deferred:* vertex animation
   textures are a candidate for v0.5 if rigid animation reads poorly.

## Consequences

**Positive**
- One material codebase for WebGPU and WebGL2; WebGPU users get lower CPU cost.
- Instancing keeps draw calls flat as unit counts grow to 200+.
- Terrain edits are cheap and incremental (1–2 chunks per crater).

**Negative / costs**
- WebGPURenderer and TSL APIs still move between three.js releases; upgrades cost
  1–2 days and need visual diffs.
- No skinning limits animation expressiveness.
- Mesher worker adds a third thread and a message protocol.
- three.js core (~170 KB gz with WebGPU path) must be lazy-loaded after the shell.

## Verification

- Perf gate (prototype v0.1): 300 units + full terrain at 60 fps on the reference Iris
  Xe laptop in both backends (`?gl=1` forces WebGL2).
- Weekly CI visual regression: Playwright screenshots of 6 canonical scenes per backend
  per tier, perceptual diff < 1% vs baseline.
- Renderer stats overlay asserts draw calls ≤ 250 and triangles ≤ 750k in the 1v1
  stress replay; CI fails above.
- Crater → re-meshed chunk visible within 2 frames of the edit event (p95).

## Revisit when

- Firefox and Safari WebGPU usage > 90% of sessions (drop WebGL2 tuning effort).
- Rigid animation fails playtest readability (adopt VAT).
- three.js WebGPU path regresses perf by > 15% in a release we need.
