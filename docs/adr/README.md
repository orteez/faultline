# Architecture Decision Records

Faultline's binding engineering decisions. Process, statuses and when an ADR is required
are defined in [ADR-0001](0001-record-architecture-decisions.md). New ADRs start from
[0000-template.md](0000-template.md); claim the next number by adding a row below.

| # | Title | Status | Date |
| --- | --- | --- | --- |
| [0000](0000-template.md) | Template | — | — |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted | 2026-12-16 |
| [0002](0002-monorepo-pnpm-typescript.md) | Monorepo with pnpm workspaces, TypeScript project references and a Go server module | Accepted | 2026-12-16 |
| [0003](0003-deterministic-lockstep-simulation.md) | Deterministic lockstep simulation at 20 Hz in a Web Worker | Accepted | 2026-12-16 |
| [0004](0004-fixed-point-math-and-prng.md) | Q16.16 fixed-point math, lookup-table trig and per-system PRNG streams | Accepted | 2026-12-16 |
| [0005](0005-ecs-data-layout.md) | ECS data layout: SoA typed arrays, bitset queries, deterministic ids, fixed system order | Accepted | 2026-12-16 |
| [0006](0006-sim-worker-and-render-bridge.md) | Sim worker and render bridge: SAB when isolated, transferable double buffer otherwise | Accepted | 2026-12-16 |
| [0007](0007-rendering-threejs-webgpu.md) | Rendering with three.js WebGPURenderer, TSL toon shading and instanced draws | Accepted | 2026-12-16 |
| [0008](0008-heightfield-terrain-and-terraform-transactions.md) | Heightfield terrain, transactional terraform and incremental anti-wall-in connectivity | Accepted | 2026-12-16 |
| [0009](0009-hierarchical-pathfinding-flow-fields.md) | Hierarchical pathfinding: chunk portal graph plus cached per-chunk flow fields | Accepted | 2026-12-16 |
| [0010](0010-netcode-transport-relay.md) | Netcode transport and relay ordering authority | Accepted | 2026-12-16 |
| [0011](0011-go-backend-services.md) | Go backend services | Accepted | 2026-12-16 |
| [0012](0012-data-driven-content-effects.md) | Data-driven content and effects system | Accepted | 2026-12-16 |
| [0013](0013-versioning-and-release.md) | Versioning and release strategy | Accepted | 2026-12-16 |
| [0014](0014-replays-snapshots-reconnect.md) | Replays, snapshots and reconnect | Accepted | 2026-12-16 |
| [0015](0015-performance-budgets-quality-tiers.md) | Performance budgets and quality tiers | Accepted | 2026-12-16 |
| [0016](0016-asset-pipeline-progressive-loading.md) | Asset pipeline and progressive loading | Accepted | 2026-12-16 |
| [0017](0017-anti-cheat-ranked-integrity.md) | Anti-cheat and ranked integrity | Accepted | 2026-12-16 |
| [0018](0018-telemetry-privacy-balance.md) | Telemetry, privacy and balance data | Accepted | 2026-12-16 |
| [0019](0019-headless-arena-simulation.md) | Headless arena simulation for fast gameplay iteration | Accepted | 2026-12-17 |
| [0020](0020-cross-engine-determinism-verification.md) | Verify determinism across browser engines with Playwright golden-replay runs | Accepted | 2026-12-17 |
| [0021](0021-desync-divergence-diagnosis.md) | Diagnose desyncs with a replay divergence finder and component-level state diffs | Accepted | 2026-12-17 |
| [0022](0022-property-based-and-fuzz-testing.md) | Property-based and fuzz testing for decoders of untrusted input | Accepted | 2026-12-17 |
| [0023](0023-client-and-editor-browser-tests.md) | Browser smoke and visual-regression tests for the client and map editor | Accepted | 2026-12-17 |
| [0024](0024-render-performance-instrumentation.md) | Render performance instrumentation and a scripted render benchmark | Accepted | 2026-12-17 |
| [0025](0025-relay-load-and-soak-testing.md) | Relay load and network-soak testing with simulated headless clients | Accepted | 2026-12-17 |
| [0026](0026-authoritative-match-descriptor.md) | One authoritative match descriptor builds every simulation | Accepted | 2026-12-21 |
| [0027](0027-canonical-replay-container.md) | One canonical, self-describing replay container | Accepted | 2026-12-21 |
| [0028](0028-match-tickets-and-session-identity.md) | Slot-bound match tickets, resume tokens and service authentication | Accepted | 2026-12-21 |
| [0029](0029-checkpoints-snapshot-trust-desync-response.md) | Checkpoint semantics, verified snapshots and desync response | Accepted | 2026-12-21 |
| [0030](0030-relay-match-lifecycle.md) | Relay-owned match lifecycle, results and durable replay delivery | Accepted | 2026-12-21 |
| [0031](0031-staged-backend-persistence.md) | Staged backend persistence: bounded memory now, Postgres with accounts | Accepted | 2026-12-21 |
| [0032](0032-ai-execution-tiers.md) | Two AI tiers: in-sim takeover and host-side bots | Accepted | 2026-12-21 |
| [0033](0033-deterministic-fog-of-war.md) | Deterministic team visibility for fog of war | Accepted | 2026-12-21 |
| [0034](0034-rebuild-online-resumes-from-tick-0.md) | Rebuild online resumes from tick 0 instead of trusting a peer's snapshot | Accepted | 2026-12-23 |
| [0036](0036-keep-the-running-sim-across-a-socket-drop.md) | Keep the running sim across a socket drop and send only the missed turns | Accepted | 2026-12-24 |
| [0037](0037-retry-a-first-connection-until-the-client-speaks.md) | Retry a first connection, and let a ticket claim its slot again until the client speaks | Accepted | 2026-12-25 |
| [0038](0038-tell-players-when-another-player-goes-silent.md) | Tell players when another player goes silent, without a protocol bump | Accepted | 2026-12-25 |
| [0039](0039-reconnect-on-a-new-path.md) | Reconnect on a new path, so that Firefox does not hold the socket back | Accepted | 2026-12-25 |
| [0040](0040-graphics-quality-tiers-one-ladder.md) | Graphics quality tiers as one ladder, stepped down by frame pace | Accepted | 2026-12-25 |
| [0041](0041-show-disasters-in-the-world-and-on-the-minimap.md) | Show disasters in the world and on the minimap, from current state | Accepted | 2026-12-25 |

## Reading order

- **Sim / gameplay engineers:** 0003 → 0004 → 0005 → 0008 → 0009 → 0012 → 0032 → 0033.
- **Client / rendering:** 0006 → 0007 → 0015 → 0016 → 0040 → 0041.
- **Server / online:** 0010 → 0011 → 0014 → 0017 → 0018, then 0026 → 0028 → 0029 → 0027 → 0030 → 0031.
- **Testing & tooling:** 0019 → 0020 → 0021 → 0022 → 0023 → 0024 → 0025.
- **Everyone:** 0001, 0002, 0013.

The [v0.4 architecture review](../design/arch-review-v0.4.md) compares these decisions with the code and explains why
0026–0033 were written.

## Status legend

- **Proposed:** under review in an open PR; not binding yet.
- **Accepted:** binding; code review and CI enforce it.
- **Superseded by ADR-XXXX:** replaced; kept for history.
- **Rejected / Deprecated:** kept so the question is not reopened blind.
