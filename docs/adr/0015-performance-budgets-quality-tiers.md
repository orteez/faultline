# ADR-0015: Performance budgets, quality tiers and perf CI

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

"Click a link and play" only works if the game loads fast and runs smoothly on ordinary laptops.
The GDD targets 60 fps with 200 units on a 2020 integrated GPU, a first match after ~15 MB and
< 40 MB in total. The review found that a pop cap of 80 per player × 6 players (480 pop) is
incompatible with the "200 units on screen" target, so caps must depend on the mode. Budgets
that are not enforced in CI erode within weeks, so this ADR sets numbers *and* gates.

## Decision

### 1. Budgets (hard, CI-gated unless marked "field")

| Area | Budget | Measured by |
|---|---|---|
| Shell JS (HTML + boot + menu UI, before three/sim) | **< 200 KB gzipped** | `size-check` on build output |
| Time to first interaction (menu clickable) | **< 3 s** on "Fast 4G" (9 Mbps, 170 ms RTT), mid-tier laptop | Lighthouse CI + Playwright trace |
| First match playable (shell + engine + sim + first-match pack) | **< 10 MB** downloaded | `size-check` on pack manifest |
| Total install (all factions, maps, audio, both quality sets) | **< 40 MB** | `size-check` |
| Click → in-match | **< 15 s** cold, **< 4 s** warm cache (GDD) | Playwright |
| Frame rate | **60 fps** (p95 frame ≤ 16.7 ms) at the 1v1 cap on a 2020 iGPU (Intel Iris Xe / Vega 8) at "med" tier | bench harness + field |
| Sim tick (worker) | **p95 < 8 ms**, p99 < 12 ms at 400 entities (budget is 50 ms/tick; headroom is for fast-forward and low-end) | bench harness |
| Terrain edit + local path invalidate | **< 2 ticks** (100 ms) until units use the new route | bench harness |
| Main-thread long tasks during match | none > 50 ms; input → UI feedback < 1 frame | PerformanceObserver (field) |
| Memory | < 600 MB JS heap + GPU at high tier, < 350 MB at low tier | field |
| Worker → main snapshot | < 0.5 ms copy/transfer per tick | bench |

### 2. Population and entity caps

Pop is a **per-entity weight** from content (infantry squad 2, vehicle 3–4, aircraft 3, super unit 10, Dozer 2).

| Mode | Pop cap per player | Max pop on map | Notes |
|---|---|---|---|
| 1v1 | **80** | 160 | GDD value |
| 2v2 | **60** | 240 | |
| 3v3 | **50** | 300 | |
| Co-op vs AI | 60 (AI 60) | ≤ 240 | |

Sim budget: **≤ 400 simulated entities** (units + projectiles with state + buildings), which corresponds to roughly
200 rendered *unit models* visible at once (squads render as 1–5 models from one entity). Caps live in content
`tuning.popCaps` and are part of CONTENT_VERSION.

### 3. Quality tiers: low / med / high / ultra

> The tier table below is superseded by [ADR-0040](0040-graphics-quality-tiers-one-ladder.md) §1: there is no *ultra* yet, and particles and MSAA are the same at every
> tier. The budgets still hold. Its §3 says how this section's adaptation rules will change.

| Setting | low | med | high | ultra |
|---|---|---|---|---|
| Render scale (DPR cap) | 0.75 × 1.0 | 1.0 × 1.5 | 1.0 × 2.0 | native |
| Shadows | off (blob decals) | 1 cascade 1024 | 2 cascades 2048 | 3 cascades 2048 + soft |
| Terrain LOD distance | 0.5× | 1× | 1.5× | 2× |
| Particles (max live) | 1,500 | 4,000 | 10,000 | 20,000 |
| Post (bloom, tilt-shift, AO) | none | bloom | bloom + tilt-shift | + SSAO |
| Unit LOD bias | LOD1 start | default | default | LOD0 extended |
| Textures | KTX2 half-res | full | full | full |

**Detection at startup (< 50 ms):**
1. Renderer: WebGPU if `navigator.gpu.requestAdapter()` succeeds and the adapter is not blacklisted, else WebGL2.
2. Seed tier from `adapter.info` / `WEBGL_debug_renderer_info` (a known-GPU table: iGPU → med, dGPU → high,
   software/SwiftShader → low), `deviceMemory`, `hardwareConcurrency`, and the mobile UA hint.
3. A 1.5 s **micro-benchmark** during the menu (render a hidden 200-unit scene). If p90 > 14 ms, step down.

**Runtime adaptation:** an EWMA of frame time over 2 s. If p90 > 18 ms for 3 s, step **down** one tier sub-step (render
scale first, then particles, shadows, post). If p90 < 11 ms for 20 s, step **up** one sub-step, never above the user-chosen
maximum. Adaptation never changes the sim. Manual override is always available and is persisted. The perf HUD (`F3`) shows the
tier, frame time, sim tick time and entities.

### 4. Perf CI

- **Bundle gate (`pnpm size`)**: a small in-repo script (size-limit-style) reads `budgets.json` and the Vite
  manifest. It reports gzip/brotli size per chunk group (shell, engine, sim, packs) and fails the PR if a budget is exceeded or
  a chunk grows > 5% without a `perf-budget-ack` label. It posts a size diff comment.
- **Bench harness (`packages/bench`)**: deterministic scenarios run headless in Node for the sim and in Playwright Chromium for
  rendering:
  - `sim-400`: 400 entities fighting + 2 flow-field targets, 2,000 ticks → tick p50/p95/p99.
  - `terraform-storm`: an ultimate touching 30 chunks → ticks until paths are valid.
  - `render-200`: 200 units + 2 big VFX, 1080p, med tier → frame p95 (on a CI GPU runner when available, else
    SwiftShader as a *relative* regression check only).
- The bench results go to a JSON artifact and are compared to the `main` baseline. A regression of > 10% on p95 fails, and > 5% warns.
- Nightly: a full bench on a reference 2020 iGPU laptop (self-hosted runner) with trend charts.

## Alternatives considered

- **One global pop cap of 80:** Rejected. 3v3 = 480 pop, about 2.5× over the entity budget. Pathing and rendering would collapse.
- **Only a manual graphics menu:** Rejected. Most browser players never open settings, and a bad first match loses them.
- **Dynamic resolution only:** Rejected. It does not fix particle or shadow overdraw on iGPUs, which is the main cost in big fights.
- **Lighthouse only for perf CI:** Rejected. It cannot see sim tick time or in-match frame time.

## Consequences

**Positive**
- Explicit, enforced numbers make "fast" a property of the codebase, not a hope.
- Smaller team games feel just as big per screen. Rendering and sim costs stay bounded in all modes.
- Players on weak hardware get a playable game with no configuration.

**Negative**
- Per-mode pop caps change balance between modes. Unit costs may need per-mode tuning (content knobs).
- Maintaining the GPU table and a self-hosted iGPU runner has an ongoing cost.
- The 10 MB first-match budget forces aggressive asset splitting (ADR-0016).

## Verification

- All CI gates above are green on `main`. A budget exception needs an ADR amendment.
- Field telemetry (ADR-0018): frame-time p95 ≤ 16.7 ms in ≥ 80% of match-minutes on med tier; tier step-downs in
  < 20% of matches; TTI p75 < 3 s.
- Release gate for v0.6+: every budget green on low/med/high on the reference devices (2020 Iris Xe laptop, M1 MacBook Air,
  2019 Chromebook for low tier).

## Revisit when

- Field data shows > 25% of players below med tier (cut more), or > 50% on high (raise the defaults).
- WebGPU reaches > 85% of sessions (consider dropping WebGL2-specific fallbacks to free bundle size).
- We add tablet/touch as a first-class platform (thermal limits need separate budgets).
