# ADR-0021: Diagnose desyncs with a replay divergence finder and component-level state diffs

- **Status:** Proposed
- **Date:** 2026-12-17
- **Deciders:** WS-SIM, WS-OPS, WS-NET
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0005](0005-ecs-data-layout.md),
  [ADR-0014](0014-replays-snapshots-reconnect.md), [ADR-0020](0020-cross-engine-determinism-verification.md)

## Context

Every tool we have answers *whether* two runs diverged: `fl golden check`, `fl replay run` (with recorded hashes) and,
in a live match, the relay's per-slot hash comparison (ADR-0003). None answers *where*. A checkpoint hash every 50 ticks
says the state differed somewhere in a 50-tick window, across thousands of SoA arrays, terrain cells and RNG states.
ADR-0003 already requires clients to upload a bounded state dump (≤ 2 MB) and a command log on mismatch, but there is
nothing that turns two dumps into an answer.

Desyncs are the most expensive bug class in a lockstep game: they are often engine- or timing-specific, show up late in
long matches, and are hard to reproduce by hand. Diagnosis time, not detection, is the bottleneck.

## Decision

**We will add a deterministic state-dump format to `@faultline/sim` and a `fl replay diff` command to devkit that
finds the first divergent tick by bisection and reports the differing components field by field.**

1. **State dump (sim).** A new public export, `dumpState(sim): StateDump`, that lists every piece of hashed state as
   named sections: each SoA component array (by component name), heightfield and terrain layers, each `sim.rngs.*`
   stream state, player state and the tick. Its hash must equal `sim.stateHash()`; a test enforces that, so a new
   component that is hashed but not dumped fails CI. Dumping is read-only and allocates; it never runs inside a tick.
2. **Divergence finder (devkit).**
   - `pnpm fl replay diff <a> <b> [--json]` takes two replays, or one replay and two engine hash files from ADR-0020.
   - It finds the last matching checkpoint, then re-simulates from there tick by tick, hashing every tick, to find the
     first divergent tick `T`.
   - At `T` it diffs the two `StateDump`s and prints, per section, the entity ids and fields that differ, the first
     command applied at or before `T` that touched those entities, and the system that last wrote them (systems run in
     a documented order, so the finder re-runs `T` one system at a time).
3. **Cross-engine mode.** The ADR-0020 harness can return a `StateDump` from the browser worker at a requested tick, so
   `fl replay diff --engine firefox` compares Node against a real engine without a person in the loop.
4. **Live desync reports.** The dump uploaded by clients on a relay hash mismatch (ADR-0003) uses this format, so a
   report from the field opens directly in `fl replay diff`.

## Alternatives considered

1. **Hash every tick in production.** Gives tick-level detection for free. *Rejected because* hashing all state every
   tick costs worker time (ADR-0015) and still does not say which field differed.
2. **Per-system sub-hashes recorded in replays.** Cheaper to compare. *Kept as a possible optimisation* inside the finder,
   but rejected as the only tool: it localises to a system, not to an entity and field.
3. **Manual `console.log` bisection.** *Rejected:* it is what we are trying to stop doing.

## Consequences

**Positive**

- A desync becomes "tick 8412, entity 311, `Position.x`, written by movement after command `move(p1, …)`" in one
  command.
- The dump/hash equality test also catches state that is hashed but forgotten by snapshots (ADR-0014).

**Negative / costs**

- `dumpState` must be kept in sync with every new component. The equality test makes forgetting it a CI failure rather
  than a silent gap.
- Adding `dumpState` is a public-API addition to `@faultline/sim`. It does not change the hash, so no `SIM_VERSION` bump.

## Verification

- Test: `hashDump(dumpState(sim)) === sim.stateHash()` at random ticks of every golden replay.
- Test: inject a one-field perturbation at a known tick into a replay copy; `fl replay diff` reports that exact tick,
  entity and field.
- `fl replay diff` on two 15-minute matches that diverge at the end finishes in < 10 s on a dev laptop.

## Revisit when

- Dumps exceed the ADR-0003 2 MB upload bound at the entity cap: add per-section compression or delta dumps.
- Telemetry (ADR-0018) shows desync reports that the finder cannot localise (for example, divergence in host-side code
  outside the sim).
