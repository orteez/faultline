# ADR-0022: Property-based and fuzz testing for decoders of untrusted input

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-NET, WS-OPS, WS-SIM
- **Related:** [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0010](0010-netcode-transport-relay.md),
  [ADR-0014](0014-replays-snapshots-reconnect.md), [ADR-0017](0017-anti-cheat-ranked-integrity.md)

## Context

Several components parse bytes that a hostile or buggy peer controls:

| Decoder | Where | Input source |
| --- | --- | --- |
| `decodeMessage` / `readCommand` | `packages/protocol` | relay → every client |
| `Decode` / `DecodeBody` | `server/internal/protocol` | every client → relay |
| `parseHandshake` | `packages/protocol` | client → relay text handshake |
| `decodeMap` / `rleDecode` | `packages/map` | user-made maps, editor exports |
| `parseReplayDoc`, `.flr` loader | `packages/devkit` (and later the client) | shared replay files |

The Go side already has one fuzz target (`FuzzDecode` in `server/internal/protocol/protocol_test.go`). The TypeScript
decoders, the map codec and the replay loader have only example-based tests. `packages/fixed/test/properties.test.ts`
runs ≥ 10k cases with a hand-rolled generator, which works but cannot shrink a failing case to a minimal input.

A malformed command that crashes or, worse, is decoded differently by the TS client and the Go relay is both a
desync and an anti-cheat hole (ADR-0017).

## Decision

**We will use `fast-check` for property-based tests of every TypeScript decoder and Go native fuzzing for every Go
decoder, with round-trip, no-throw-except-typed-error and TS↔Go agreement properties, run briefly on PRs and long
nightly.**

1. **Properties for each decoder.**
   - *Round trip:* `decode(encode(x))` deep-equals `x` for arbitrary valid values (arbitraries derived from the
     protocol and map type definitions).
   - *Totality:* for arbitrary bytes, `decode` either returns a value or throws the package's typed error
     (`ProtocolError`, `MapFormatError`, `ReplayFormatError`); never a `RangeError`, `TypeError` or a hang.
   - *Bounds:* decoded lengths and counts never exceed the declared limits (allocation is bounded by input size).
2. **TS↔Go agreement.** A Go test reads a corpus of TS-generated frames (valid and mutated) from
   `packages/protocol/test/vectors/` and asserts the Go decoder accepts exactly the same frames and yields the same
   commands. Crashers found by either fuzzer are added to that corpus.
3. **Go fuzzing.** Add `FuzzDecodeBody` and `FuzzHandshake` next to the existing `FuzzDecode`, seeded from the shared
   vectors. Crashers are committed under `testdata/fuzz/`.
4. **Fixed-point maths.** Migrate `properties.test.ts` to `fast-check` with a fixed seed so failures shrink to a
   minimal counterexample. Determinism is unaffected: tests are not part of the sim.
5. **Budgets.** PR: 1,000 runs per property and `go test -fuzz` for 30 s per target. Nightly: 100,000 runs and 10 min
   per Go target.
6. **Dependency scope.** `fast-check` is a devDependency of the test projects only, which keeps the "no new runtime
   dependencies in `fixed`, `sim`, `content`, `protocol`" rule intact.

## Alternatives considered

1. **Hand-written generators (status quo for `fixed`).** *Rejected because* there is no shrinking and every package
   would reinvent them.
2. **Coverage-guided JS fuzzing (Jazzer.js).** Stronger at finding deep parser paths. *Deferred:* it needs native
   bindings and a separate runner; revisit if property tests stop finding bugs while field crashes continue.
3. **OSS-Fuzz.** *Deferred until* the repository is public.

## Consequences

**Positive**

- The wire format and map format gain machine-checked contracts, and TS and Go can no longer silently disagree.
- Minimal shrunk counterexamples make failures easy to turn into regression tests.

**Negative / costs**

- One new devDependency and a few CI minutes nightly.
- Arbitraries must be updated when the protocol or map schema changes. They live next to the schema, so a schema PR
  updates them in the same change.

## Verification

- Each listed decoder has round-trip, totality and bounds properties in its package's `test/` directory.
- A seeded mutation (an off-by-one length check) is caught by the PR-budget run within 1,000 cases.
- Nightly fuzz runs file their crashers as committed corpus entries; 0 open crashers at each milestone gate.

## Revisit when

- A protocol or map parsing bug reaches players despite these tests.
- We add a new untrusted input (chat, mod files, lobby metadata): it gets the same three properties before it ships.
