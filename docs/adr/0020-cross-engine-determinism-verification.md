# ADR-0020: Verify determinism across browser engines with Playwright golden-replay runs

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-OPS, WS-SIM
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0004](0004-fixed-point-math-and-prng.md),
  [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0014](0014-replays-snapshots-reconnect.md),
  [ADR-0021](0021-desync-divergence-diagnosis.md), `.github/workflows/ci.yml` (`determinism` job TODO)

## Context

Lockstep (ADR-0003) only works if every client computes the same state hash for the same seed and commands. Today that
is checked in one engine: `pnpm fl golden check` runs the six golden replays in Node (V8). Players run Chromium,
Firefox (SpiderMonkey) and Safari (JavaScriptCore). The three engines differ in exactly the places our rules worry about:
integer coercion edge cases (`| 0`, `>>> 0`, `Math.imul`), typed-array behaviour, sort stability assumptions and JIT
tiers that only kick in after thousands of ticks.

ADR-0003 already names a v0.3 gate of "0 desyncs in 100 matches" across engines, and ADR-0014 asks that 50 recorded
matches reproduce their footer hash on Chromium, Firefox and WebKit. The CI job that would check this is commented out.
Nothing runs the sim in a real browser worker today, so a cross-engine desync would first surface in a multiplayer
playtest, where it is far more expensive to diagnose.

## Decision

**We will run the golden-replay corpus inside the real sim Web Worker in Chromium, Firefox and WebKit with Playwright,
and require every checkpoint hash to equal the Node result, on every PR that touches `packages/sim` or `packages/fixed`
and nightly for the full corpus.**

1. **Harness.** A new private test package, `tests/determinism-e2e` (`@faultline/determinism-e2e`, owned by WS-OPS),
   contains:
   - a tiny Vite page that loads `@faultline/sim` in a dedicated `Worker` (the same module shape as
     `apps/client/src/sim.worker.ts`, no renderer);
   - a Playwright spec that feeds each `packages/devkit/golden/*.json` document to the worker and collects
     `{tick, hash}` at every checkpoint the document records;
   - output written to `artifacts/replay-hashes/<engine>.json`.
2. **Comparison.** `scripts/compare-replay-hashes.mjs` compares every engine's file against a Node run of the same
   corpus (`runDoc` from `@faultline/devkit`). Any difference fails the job and prints the first mismatching
   `(replay, tick)`. ADR-0021's `fl replay diff` is the follow-up tool.
3. **Corpus tiers.**
   - PR (paths `packages/sim/**`, `packages/fixed/**`, `packages/content/**`): the existing golden replays, all three
     engines. Budget: ≤ 6 min wall time.
   - Nightly: the golden replays plus 50 arena matches (`fl sim batch --seeds 50`, recorded with
     `fl replay record`), long enough (≥ 10,000 ticks) to reach optimising JIT tiers.
4. **Engines.** Playwright's bundled Chromium, Firefox and WebKit on `ubuntu-latest`. A weekly job adds real Safari on a
   macOS runner, because Playwright's WebKit is not byte-identical to Safari's JSC build.
5. **Failure artifacts.** On failure, upload the hash files and the Playwright trace for the failing engine.

## Alternatives considered

1. **Node only (status quo).** *Rejected because* it exercises one engine; the bugs we fear are engine differences.
2. **Run the sim in other JS engines from the command line (jsvu: SpiderMonkey/JSC shells).** Faster and no browser.
   *Rejected as the primary check because* shells skip the Worker, structured-clone and typed-array transfer paths the
   client uses. Kept as an optional local tool.
3. **BrowserStack/Sauce Labs device grid.** *Deferred:* real mobile Safari coverage is valuable post-v0.6, but costs money
   and adds a network dependency to CI.
4. **Rely on in-match desync reports (ADR-0003).** *Rejected because* players would find the bug for us.

## Consequences

**Positive**

- Cross-engine desyncs fail a PR instead of a playtest.
- Satisfies the ADR-0003 v0.3 gate and the ADR-0014 replay verification with a concrete, automated check.
- The same harness later carries client smoke tests (ADR-0023) and render benchmarks (ADR-0024).

**Negative / costs**

- ~3–6 extra CI minutes on sim PRs and a heavier nightly. Browser downloads are cached by Playwright's cache key.
- A new devDependency (`@playwright/test`) at the workspace level. It is a test tool only; the deterministic packages
  gain no runtime dependency.
- WebKit on Linux is a proxy for Safari, not the same thing; the weekly macOS run closes that gap.

## Verification

- The job fails when a deliberately non-deterministic change is introduced on a test branch (for example a
  `Math.fround` in a movement step, or a float accumulator), and passes on `main`.
- PR job wall time ≤ 6 min at the current corpus size; flake rate < 1% over 100 nightly runs (tracked in the job
  summary).
- v0.3 gate: 0 hash mismatches across 100 nightly arena matches on all three engines.

## Revisit when

- The corpus grows past the 6-minute PR budget: shard by replay or move long matches to nightly only.
- Players report a desync that this matrix did not catch: add the engine or platform it came from.
- WebAssembly or SIMD enters the sim: add a cross-CPU (x86/ARM) runner to the matrix.
