# ADR-0016: Asset pipeline and progressive loading

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The art direction is stylized toon with gradient textures: units are 1.5–3k triangles with 3 LODs and one gradient atlas per faction
(GDD). Budgets (ADR-0015): shell < 200 KB gz, first match < 10 MB, total < 40 MB, and click to match < 15 s cold.
The renderer is three.js (WebGPURenderer with WebGL2 fallback). Players arrive from links and portals with an empty cache,
and some will want to play vs AI offline later. Audio is listed as missing in the GDD review.

## Decision

### 1. Source → runtime pipeline

```
Blender (.blend, in git-lfs under assets-src/)
  └─ export script (Blender CLI, python) → glTF 2.0 (.glb) per model, LOD0–2 as separate meshes
      └─ gltf-transform pipeline (pnpm assets:build):
           dedup, weld, quantize (positions 14-bit, normals 8-bit oct), meshopt compression (EXT_meshopt_compression)
           textures → KTX2 (UASTC for gradient atlases/normal maps; ETC1S for large albedo/UI)
           validate: tri budget per LOD, max 1 material per unit, atlas UV range, node naming
      └─ emits apps/client/public-gen/<pack>/<name>.<contentHash>.glb + packs/<pack>.json manifest
```

- **Meshopt is the default** over Draco. It decodes faster (a WASM decoder of ~20 KB vs ~150 KB for Draco), it compresses
  animation and morph data, and it is gzip/brotli-friendly. Draco is allowed only for static props where
  it wins by > 25% on size, which the pipeline decides per asset.
- **Per-faction gradient atlas:** one 512×512 UASTC KTX2 (≈ 170 KB) per faction holding toon ramps and gradient strips. All
  units of a faction share one material, so instancing gives one draw call per unit type and LOD. Team color is a
  per-instance attribute masked by the atlas alpha channel (≥ 30% coverage rule, checked by the validator using UV-area sampling).
- **Budgets enforced by the pipeline:** unit LOD0 ≤ 3k tris, LOD1 ≤ 1.2k, LOD2 ≤ 400; building ≤ 6k; any
  single `.glb` ≤ 400 KB. Terrain is procedural from the heightfield plus a tiling material atlas (≤ 1 MB per biome).
- Animation: vertex animation textures (VAT) for squads and crowds, skeletal only for super units and leaders' portraits.

### 2. Content-hashed CDN

- All runtime assets live at `cdn.faultline.gg/a/<contentHash>.<ext>` with `Cache-Control: public, max-age=31536000, immutable`.
  Brotli is precompressed for JSON/JS/glb. KTX2 is served as is.
- Pack manifests (`packs/<pack>.<hash>.json`) list assets, sizes and dependencies. The build manifest (ADR-0013) points to
  the pack manifests, so a client fetches only what changed between versions.

### 3. Load order

| Stage | Contents | Budget (gz) | Trigger |
|---|---|---|---|
| 0. Shell | HTML, CSS, boot JS, i18n strings (current locale), menu UI, font subset | < 200 KB | first request |
| 1. Menu | menu background scene (low-poly diorama), UI SFX, music intro (30 s loop) | < 1.5 MB | after shell paint |
| 2. Engine | three.js renderer chunk, sim worker, content DB | ~1.2 MB | prefetched while menu idles |
| 3. First-match pack | player's faction + tutorial opponent's faction LOD0–2, first map + biome, core VFX, core SFX, Terra/Rook VFX | < 7 MB | prefetched as soon as the menu is interactive |
| 4. Background | other faction/leaders, other maps, high-tier textures, music tracks, VO | rest (≤ 40 MB total) | `requestIdleCallback`, with network-aware pausing during matches |

- Total stages 0–3 < 10 MB. The first match **never waits** on stage 4. If a needed asset is missing (e.g. an
  opponent picked an unloaded leader), the loading screen fetches that one pack with priority (≤ 2 MB per leader pack).
- `Save-Data`/`effectiveType` 2g/3g: skip background prefetch and only load on demand.
- Fallback mesh: every unit has a 200-tri "proxy" in the first-match pack, so a late asset never blocks gameplay.

### 4. Service worker / PWA (offline vs AI)

- Workbox-free, hand-written SW (< 8 KB). Precache stages 0–3 on install. Cache stage-4 assets as they load (cache-first,
  since URLs are immutable). The cache name includes `buildHash`. Old caches are deleted after the new SW activates in the menu.
- An installable PWA manifest. **Offline mode** lists only modes whose assets are cached: skirmish vs AI, tutorial,
  and local replays. Ranked/online show "offline".
- In portal embeds (no SW allowed in some iframes) everything degrades to the HTTP cache. Nothing breaks.

### 5. Audio

- Formats: **Opus in WebM** as primary. **AAC in MP4** as the fallback for older Safari (chosen by
  `canPlayType`). Both are produced by the pipeline from 48 kHz WAV masters.
- Playback through one `AudioContext`. SFX are decoded to `AudioBuffer`s in a pool. Music and VO are streamed via
  `MediaElementAudioSourceNode`. Mixer buses: master / music / sfx / ui / voice, with ducking of music under VO and ultimates.
- Voice limit: 32 simultaneous SFX voices, priority-based (terrain edits and ultimates have high priority, small arms low).
  Spatialisation is cheap stereo panning plus distance attenuation (no HRTF).
- Budgets: SFX total ≤ 3 MB (≤ 1 MB in the first-match pack), music ≤ 6 MB (96 kbps Opus, streamed), VO ≤ 4 MB per locale
  (64 kbps mono, lazy). Subtitles for all VO (accessibility pillar).

## Alternatives considered

- **Draco everywhere (as the GDD says):** Rejected as the default. Its larger decoder and slower decode hurt the 10 MB/15 s
  goal. Kept per-asset where it is meaningfully smaller.
- **Basis-less PNG/WebP textures:** Rejected. GPU memory is 4–8× larger and there is no GPU-native compression on iGPUs.
- **One big bundle with no packs:** Rejected. It breaks the 10 MB first-match budget.
- **Workbox:** Rejected. Its size and abstraction are not needed with immutable hashed URLs.
- **MP3/OGG Vorbis:** Rejected. Opus is smaller at the same quality, and Safari decodes Opus in WebM on modern versions with AAC as the safety net.

## Consequences

**Positive**
- Fast first match and near-instant return visits (everything immutable and cached).
- One material per faction keeps draw calls in the low hundreds even at 200 units + buildings.
- Offline vs AI works as a real feature, not a promise.

**Negative**
- Pipeline tooling (Blender CLI + gltf-transform + KTX encoder) must run in CI; artists need it locally (we ship a Docker image).
- VAT for squads limits animation blending.
- Two audio encodes per asset doubles audio storage (it does not double downloads).

## Verification

- `pnpm assets:build` fails on any per-asset budget violation. `pnpm size` (ADR-0015) checks the stage totals.
- Playwright cold-load test on throttled "Fast 4G": menu interactive < 3 s and tutorial match started < 15 s.
- Offline E2E: install SW, go offline, start a skirmish vs AI, play 2 minutes, no network errors.
- Visual regression: the style-target scene is rendered in CI and compared (SSIM ≥ 0.98) after pipeline changes.

## Revisit when

- WebGPU texture compression formats (ASTC/BC on all targets) make KTX2 transcoding unnecessary.
- Total content passes 40 MB (more biomes and leaders): introduce optional "HD pack" downloads.
- Draco or meshopt tooling changes the size/decode trade-off materially.
