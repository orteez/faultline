# ADR-0019: Headless arena simulation for fast gameplay iteration

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-SIM, WS-TOOLS
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0004](0004-fixed-point-math-and-prng.md),
  [ADR-0005](0005-ecs-data-layout.md), [ADR-0012](0012-data-driven-content-effects.md),
  [ADR-0015](0015-performance-budgets-quality-tiers.md), GDD §pacing (first fight ≤ 90 s, matches of 12–15 min)

## Context

Balance and pacing questions keep coming up: does +50 HP on the Hammer Tank matter? Is turtling degenerate? Do matches
last 12–15 minutes? Playtests cannot answer them quickly enough, and agents iterate on gameplay much faster than
humans can play. Before this ADR the sim had terrain, movement and terraform, but no economy, production, combat,
powers or win conditions, so no full match could be played without a client.

We need full matches with no browser, as fast as the hardware allows. They must use the *real* sim and content, because
a second approximate model would drift and give confident wrong answers. Results have to be statistically honest and
reproducible bit for bit.

## Decision

**We will play complete matches headlessly with the production `Sim` and injected content. A new Node-only package,
`@faultline/arena`, drives them with deterministic bots and runs batches on worker threads, then aggregates the
results with confidence intervals and significance tests.**

1. **Sim (SIM_VERSION 2)**
   - The match loop is data-driven from injected content: `new Sim({ seed, content?, map?, players?, maxTicks? })`.
   - Systems run in a fixed order: commands → powers → structures (build timers, production, tier upgrades) →
     economy (base income, extractors on depleting nodes) → combat (spatial hash, damage matrix, high ground +20% range
     and −15% damage taken from below) → movement → objectives.
   - The match ends when a team holds 3 of 5 control points for 60 s (only after 10:00, the GDD "closer" phase), when
     every enemy hub is destroyed, or at the tick cap, which is a draw.
   - Per-match stats are kept in typed arrays.
   - Everything stays integer or Q16.16, with no per-tick allocation in the systems.
   - Movement is straight-line with obstacle sliding. `moveUnit` is the seam where flow fields (ADR-0009) plug in later.
   - Procedural maps with an even player count are point-symmetric, so slot position carries no advantage.
2. **Bots are pure functions** of `(BotView, {rng, params, mem})` that return protocol `Command`s.
   - Those commands go through `Sim.enqueue` with the lockstep input delay, exactly like player input. Bots get no
     backdoor into sim state.
   - Each bot has its own seeded `Rng`, a jittered parameter set and a seeded think phase.
   - Bots run outside the sim, so their code may use floats; only their commands reach the deterministic core.
3. **Content overrides** are deep-partial JSON patches applied before `new Sim`. Id-keyed tables accept the full id or a
   unique suffix, and the result records the patched content's hash as `contentVersion`.
4. **Batches** use `worker_threads`, one match per message, with JSONL streamed to disk.
   - `aggregate` reports Wilson 95% intervals for win, draw and slot rates.
   - `compare` uses two-proportion z-tests and Welch t-tests.
   - `sweep` takes the cartesian product of parameter values × matchups × seeds.
5. **CLI**: `fl-sim` (and `pnpm fl sim`) provides `match | batch | sweep | compare | bench`, and every command accepts
   `--json`.

## Alternatives considered

1. **Separate fast abstract combat model (Lanchester-style).** *Rejected because* it drifts from the real sim and
   cannot represent terraform, high ground or powers.
2. **Drive the browser client headlessly (Playwright).** *Rejected because* it is orders of magnitude slower (rendering
   and real-time pacing) and flaky.
3. **Bots inside the sim as a system.** *Rejected because* bot code would then have to obey the determinism rules and
   the SIM_VERSION discipline, and it would bypass the command path that real players use.
4. **Child processes instead of worker threads.** *Rejected because* each process pays the start-up and TS-strip cost.
   Workers share a process and stay warm across matches.

## Consequences

**Positive**

- A full 15-minute 1v1 takes ~0.1–0.15 s on one core, about 6000× real time. 200 matches take ~3 s on 4 cores.
  Balance questions take seconds.
- Every result is reproducible from `(spec, simVersion, contentVersion)`. `recordReplay` produces command logs that
  `replayMatch` re-simulates to the same `finalHash`.
- The arena found real problems on day one:
  - A slot bias: unmirrored socket offsets and procedural terrain gave slot 1 a 60–70% win rate. It is now fixed and
    covered by a test.
  - Matches are short: the median is ~8 min against the 12–15 min target.
  - Leader spread: Rook at ~55% against Terra at ~31% in a round robin.

**Negative / costs**

- Bot quality bounds the conclusions. A "degenerate strategy" finding is only as good as the bots that failed to answer
  it, so findings need a human playtest before they drive a balance change.
- Every sim feature now has to be playable by bots. The rules in the sim grew a `SimTuning` block of numbers the GDD does
  not specify, such as capture time, node supply and the control-win delay. Those numbers are content-overridable and
  need design review.
- Not yet simulated:
  - fog of war
  - unit separation and collision
  - the reveal, blind, vehicle-block and aircraft-slow statuses
  - over-time damage (it is applied instantly)
  - disasters

## Verification

- `packages/arena/test`:
  - The same spec gives an identical result, finalHash and stats, both in-process and across worker threads.
  - Overrides change the content version and the outcome.
  - Every bot finishes a match within `maxTicks`.
  - Replays reproduce `finalHash`.
  - Wilson reference values are checked.
  - Perf smoke: > 1000 ticks/s.
- `packages/sim/test/systems.test.ts`: starting squad, point-symmetric procedural maps, economy and production, the
  tick-cap draw, and content injection. `banned-apis.test.ts` still guards the core.
- `fl-sim bench`:
  - One full 1v1 at ≥ 3000 ticks/s (≤ 6 s); measured 118k–185k ticks/s.
  - 200 matches ≤ 60 s on 8 cores; measured 3.3 s on 4.
- CI (proposed): `fl-sim batch --seeds 100 --json` smoke job (raised from 20 seeds, which was too few to judge a 35–65% band). It fails on errors, or if `bySlot` drifts outside 35–65%.

## Revisit when

- Flow-field pathing (ADR-0009), fog or unit separation lands. Bots and throughput numbers must be re-measured.
- Telemetry from real players (ADR-0018) disagrees with arena predictions. Then calibrate the bots against human data.
- Matches with more than 4 players or team modes become a balance focus. Teams and symmetry are only lightly exercised
  today.
