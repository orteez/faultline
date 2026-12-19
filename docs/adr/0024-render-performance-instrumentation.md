# ADR-0024: Render performance instrumentation and a scripted render benchmark

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-REN, WS-OPS
- **Related:** [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0007](0007-rendering-threejs-webgpu.md),
  [ADR-0015](0015-performance-budgets-quality-tiers.md), [ADR-0018](0018-telemetry-privacy-balance.md),
  [ADR-0023](0023-client-and-editor-browser-tests.md)

## Context

ADR-0015 sets budgets for both halves of the frame: sim tick p95 < 8 ms and render p95 ≤ 16.7 ms (60 fps with 200 units
on a 2020 iGPU at med tier), plus worker → main snapshot < 0.5 ms and no main-thread long task > 50 ms. The sim half
has a tool (`pnpm fl bench sim`, currently p95 ≈ 0.5 ms at 400 entities). The render half has none: no in-game overlay,
no draw-call or triangle counts, no repeatable scene to measure, and the ADR-0015 `render-200` CI bench is not
implemented. Render cost is where the budget is at risk (big fights, particles, shadows on iGPUs), and the runtime
tier adaptation in ADR-0015 needs the same numbers to make its decisions.

## Decision

**We will add a dev-only performance overlay to the client, a shared frame-stats module that the quality-tier logic
also uses, and a scripted Playwright render benchmark (`render-200`) that records frame-time percentiles.**

1. **Frame-stats module (new `apps/client/src/perf`, owned by WS-OPS per WORKSTREAMS).** Records per-frame: CPU frame time, GPU time (WebGPU timestamp
   queries when the adapter supports them, `EXT_disjoint_timer_query_webgl2` on WebGL2, otherwise absent), draw calls,
   triangles and programs from `renderer.info`, sim tick time and snapshot-copy time reported by the worker, and long
   tasks from `PerformanceObserver`. It keeps a ring buffer and exposes p50/p95/p99. The ADR-0015 tier controller reads
   its EWMA from here, so the overlay and the adaptation agree.
2. **Overlay.** Toggled by a debug key or `?perf`; uses `stats-gl` (a devDependency of the client, tree-shaken out of
   production builds) for the graph plus a text panel for the counters above. Off by default in release builds.
3. **Render benchmark.** `pnpm fl bench render` launches the client under Playwright with a fixed seed and the
   `render-200` scene from ADR-0015 (200 units, two large VFX, 1080p, med tier), runs a scripted 30 s camera path, and
   prints the same percentile table as `fl bench sim`, with `--json`.
4. **CI.** On GitHub-hosted runners (software rendering) the benchmark runs as a *trend* check only: it fails on
   a > 25% regression against the `main` baseline, not on the absolute budget. The absolute 16.7 ms budget is enforced
   on the self-hosted reference iGPU runner named in ADR-0015 once it exists.

## Alternatives considered

1. **Browser DevTools profiling only.** *Rejected because* it is manual, not comparable across runs and unusable in CI.
2. **Spector.js / RenderDoc captures.** Valuable for deep dives into a single frame. *Kept as ad-hoc tools*, rejected as
   the continuous metric.
3. **Lighthouse for runtime performance.** *Rejected because* it measures load and interaction, not sustained frame
   time; ADR-0015 already uses it for time-to-interactive.

## Consequences

**Positive**

- Render regressions become numbers on a PR instead of a feeling in a playtest.
- One source of truth for frame stats across the overlay, the tier controller, the benchmark and field telemetry
  (ADR-0018, aggregated and anonymised as that ADR requires).

**Negative / costs**

- Software-rendered CI numbers are noisy and unrepresentative; only relative regressions are meaningful there until
  the reference-hardware runner exists.
- GPU timer queries are unavailable on some adapters; GPU time is optional in every report.

## Verification

- The overlay shows all listed counters in both WebGPU and WebGL2 modes (covered by an ADR-0023 smoke test).
- `fl bench render --json` produces stable percentiles: run-to-run p95 variation < 10% on the same runner.
- A deliberate regression (for example disabling instancing) trips the > 25% trend check.

## Revisit when

- The self-hosted reference iGPU runner is online: make the absolute ADR-0015 budget a required check.
- WebGPU timestamp queries become universally available: make GPU time mandatory in reports.
