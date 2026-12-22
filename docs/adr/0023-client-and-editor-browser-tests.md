# ADR-0023: Browser smoke and visual-regression tests for the client and map editor

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-OPS, WS-REN, WS-UX
- **Related:** [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0007](0007-rendering-threejs-webgpu.md),
  [ADR-0015](0015-performance-budgets-quality-tiers.md), [ADR-0020](0020-cross-engine-determinism-verification.md)

## Context

`apps/client` and `apps/editor` have no automated tests. CI proves they type-check and build, not that they start.
The failure modes that matter are runtime ones:

- the WebGPU renderer fails on an adapter and the WebGL2 fallback (`?webgl`) is broken;
- the sim worker does not start, or the render bridge (SharedArrayBuffer when cross-origin isolated, transferable
  double buffer otherwise, ADR-0006) breaks in one of its two modes;
- a shader or material change silently alters the look (toon ramps, team colours from `@faultline/art-tokens`);
- the editor's live validation or `.fmap` export regresses.

These are cheap to catch in a headless browser and expensive to catch in a playtest.

## Decision

**We will add Playwright smoke tests and a small set of screenshot comparisons for the client and the editor, sharing
the Playwright setup introduced by ADR-0020.**

1. **Client smoke (every PR touching `apps/client` or packages it imports).** For each of `WebGPU` (where the runner
   supports it) and `?webgl`:
   - the page loads with no uncaught errors or console errors;
   - the sim worker reaches tick 100 and reports a hash, in both bridge modes (with and without cross-origin isolation
     headers);
   - a scripted input (box-select, move, terraform) produces a sim command and a visible state change.
2. **Editor smoke.** Open a starter map (`?map=<id>`), apply one brush, see the validator update, export `.fmap`, and
   check the exported file passes `faultline-map validate`.
3. **Visual regression.** Deterministic scenes only: fixed seed, fixed camera, paused sim, animations frozen, fixed
   device scale factor. Three to five screenshots (terrain strata, units with team colours, a terraform scar, the
   editor view) compared with Playwright's `toHaveScreenshot` at a small pixel-ratio threshold. Baselines are generated
   on the CI runner image, never on a dev machine, and updated only with an explicit `--update-snapshots` commit.
4. **Hooks.** The client exposes a test-only `window.__faultline` handle (behind `import.meta.env.MODE === "test"`) to
   read tick, hash and renderer backend, so tests do not scrape pixels for state.

## Alternatives considered

1. **Unit tests with a mocked renderer (jsdom/happy-dom).** *Rejected because* the failures above are in real GPU,
   worker and SAB paths that a DOM mock cannot exercise.
2. **Cypress.** *Rejected because* Playwright is already chosen for ADR-0020, covers Firefox and WebKit, and handles
   workers and multiple contexts better.
3. **Hosted visual diffing (Percy, Chromatic).** *Deferred:* external service and cost; a handful of in-repo baselines
   is enough at this stage.

## Consequences

**Positive**

- Boot, fallback and bridge regressions are caught on the PR that causes them.
- Art changes become reviewable diffs instead of "looks fine on my machine".

**Negative / costs**

- Screenshot baselines are sensitive to GPU, driver and font differences; pinning the runner image and keeping the set
  small limits churn.
- Software rendering on CI (SwiftShader/llvmpipe) may not support WebGPU; the WebGPU path may be smoke-tested only
  where available and covered otherwise by the WebGL2 path.

## Verification

- A PR that breaks the WebGL2 fallback, the worker start-up or editor export fails CI (checked once with a deliberate
  break on a test branch).
- Smoke suite runs in ≤ 4 min; screenshot flake rate < 2% over 50 runs before the job becomes required.

## Revisit when

- GPU-enabled CI runners become available: add WebGPU screenshot baselines and fold in ADR-0024's render benchmark.
- Screenshot churn exceeds one unexpected baseline update per week: reduce the set or raise the threshold.
