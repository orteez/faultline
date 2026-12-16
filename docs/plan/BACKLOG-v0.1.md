# Backlog — v0.1.0 Prototype

Goal and exit gate: [ROADMAP v0.1](./ROADMAP.md#v010--prototype-5-weeks). Workstream IDs: [WORKSTREAMS](./WORKSTREAMS.md). Points: Fibonacci (1 pt ≈ ½ ideal day).
Status: **DONE (scaffold)** = delivered by the initial repo scaffold; **PARTIAL** = scaffold started it, ticket finishes it; blank = to do.

## Summary

| Bucket | Tickets | Points |
|---|---|---|
| Delivered by scaffold | 10 | 47 |
| Partial | 2 | 6 (remaining) |
| To do | 28 | 150 |
| **Total** | **40** | **203** |

Capacity check: 5 weeks × ~6 contributors × ~8 pts/wk ≈ 240 pts; open work is 156 pts → ~35% buffer for gate tuning and playtest fixes.

## Tickets

| ID | Title | WS | Pts | Deps | Status | Acceptance criteria |
|---|---|---|---|---|---|---|
| FL-001 | Monorepo tooling (pnpm, TS strict project refs, Vitest, Biome, Vite, Node 22) | OPS | 5 | — | DONE (scaffold) | `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm build` pass from clean clone |
| FL-002 | GitHub Actions CI (TS + Go jobs) | OPS | 3 | FL-001 | DONE (scaffold) | PR runs typecheck/test/lint/build and `go test ./...`; red on failure |
| FL-003 | `packages/fixed`: Q16.16 ops + PCG32 PRNG + tests | SIM | 5 | FL-001 | DONE (scaffold) | mul/div/sat tests incl. overflow edges; PRNG matches reference vectors |
| FL-004 | `packages/fixed`: trig LUTs (sin/cos/atan2), isqrt, distance | SIM | 3 | FL-003 | PARTIAL | LUT error ≤ 1/1024 vs float reference; no `Math.*` float in outputs; property tests 10k cases |
| FL-005 | `packages/protocol`: command codec + `PROTOCOL_VERSION` + tests | NET | 5 | FL-001 | DONE (scaffold) | round-trip all command kinds; avg encoded size ≤ 20 B |
| FL-006 | `packages/content`: schemas, 6 leaders' powers as data, validator | CON | 5 | FL-001 | DONE (scaffold) | validator rejects missing/out-of-range fields; uses CE naming (review R20) |
| FL-007 | `server/`: Go relay skeleton + tests | NET | 5 | FL-001 | DONE (scaffold) | `go test ./...` green; WS connect + echo turn test |
| FL-008 | `packages/sim`: tick loop skeleton (20 Hz) + FNV/xxhash state hash | SIM | 5 | FL-003 | DONE (scaffold) | same seed + commands → same hash across 3 runs |
| FL-009 | `packages/sim`: heightfield (2 m cells, 8 levels, 16×16 chunks) | TER | 5 | FL-003 | DONE (scaffold) | get/set/chunkOf tests; typed arrays only |
| FL-010 | `packages/sim`: transactional terraform (validate → scratch → commit/rollback) | TER | 5 | FL-009 | DONE (scaffold) | partial-failure leaves heightfield byte-identical (review R3) |
| FL-011 | `apps/client`: Vite + three gray-box heightfield viewer wired to sim worker | REN | 4 | FL-008, FL-009 | DONE (scaffold) | dev server shows heightfield rendered from worker data |
| FL-012 | Version constants `SIM_VERSION`/`CONTENT_VERSION` + CI unbumped-change check | OPS | 3 | FL-008, FL-006 | PARTIAL | changing sim source without bump fails CI; CONTENT_VERSION = hash of content data |
| FL-013 | ECS SoA entity store (alloc/free, generations, ordered iteration) | SIM | 8 | FL-008 | | 4k entities; free-list deterministic; iteration order = ascending id; included in hash |
| FL-014 | Determinism lint rules for `packages/sim`/`fixed` | OPS | 3 | FL-001 | | CI fails on `Math.random`, `Date`, `performance.now`, `Math.sin`, `for..in`, `Object.keys` in sim |
| FL-015 | Unit locomotion: velocity, separation, arrival (fixed-point) | SIM | 8 | FL-013, FL-004 | | 300 units reach goal without overlap > 0.5 r; tick ≤ 4 ms p95 for locomotion |
| FL-016 | Chunk portal graph (HPA*) per movement class | TER | 8 | FL-009 | | route query 256×256 map ≤ 0.5 ms p95; portals recomputed per dirty chunk only |
| FL-017 | Flow fields per (destination, chunk), LRU cache | TER | 8 | FL-016 | | 200 units to one target share fields; cache hit ≥ 90% in bench |
| FL-018 | Flow-field invalidation + time-sliced rebuild (fixed work units/tick) | TER | 8 | FL-017, FL-010 | | rebuild budget in cells/tick (not ms); units keep old field until ready; completion tick deterministic (review R9) |
| FL-019 | Incremental chunk/region connectivity graph (anti-wall-in) | TER | 8 | FL-016, FL-010 | | edit rejected if any hub loses path to any other hub (allies incl., review R24); full check only on portal change; ≤ 0.3 ms p95 per edit |
| FL-020 | Terraform rules: bedrock, 15 m hub/anchor zones, level cost scaling 1x/1.5x/2x | TER | 5 | FL-010 | | rules read from content; rejection reason codes emitted as sim events |
| FL-021 | Dozer: raise/lower 3×3, ramp, 6 s action, damage interrupt (2 s) | SIM | 5 | FL-015, FL-020 | | commands via protocol; interrupt deterministic (`lastDamagedTick+40`, review R50) |
| FL-022 | Combat v0: one unit type, attack-move, height bonus (+20% range/vision, -15% dmg from below) | SIM | 5 | FL-015 | | scripted duel results match expected table; height modifiers from content |
| FL-023 | Turn-driven sim input (local loopback "relay") | NET | 3 | FL-005, FL-008 | | single-player runs through same `Turn` stream as MP; 3-tick input delay configurable |
| FL-024 | Render bridge: SAB when `crossOriginIsolated`, else transferable double buffer | REN | 8 | FL-013 | | both paths covered by Playwright (headers on/off); zero main-thread stalls > 2 ms from transfer |
| FL-025 | Render interpolation between last two ticks | REN | 3 | FL-024 | | no judder at 144 Hz (frame-to-frame position delta variance ≤ 10%) |
| FL-026 | Chunk remesh on dirty events + basic strata coloring + fresh-dirt tint | REN | 5 | FL-024, FL-010 | | crater remesh ≤ 2 ms main thread; only dirty chunks rebuilt |
| FL-027 | Instanced unit rendering (one draw per unit type) | REN | 5 | FL-024 | | 300 units ≤ 5 draw calls; 60 fps on 2020 iGPU |
| FL-028 | Headless sim runner CLI + balance harness (Node) | OPS | 5 | FL-013, FL-023 | | `pnpm sim:run replay.json` prints hashes; runs 100 AI-less scenario sims in < 60 s; basis for economy model (review R28) |
| FL-029 | RTS camera: WASD/edge/MMB pan, zoom 3 levels with tilt, bounds | UX | 5 | FL-011 | | 60 fps; pan speed scales with zoom; settings persisted |
| FL-030 | Selection & orders: click, box, shift-add, double-click type, control groups 1–9, right-click smart order | UX | 8 | FL-029, FL-023 | | select 300 units ≤ 1 ms; groups recall + double-tap centers camera |
| FL-031 | Terraform preview ghost (cost, validity green/red, reason tooltip) | UX | 5 | FL-020, FL-030 | | ghost matches sim result 100% in 500 random edits; red flash on rejection |
| FL-032 | Golden replay format + recorder/player + 5-replay corpus | OPS | 5 | FL-023, FL-028 | | format per [WORKSTREAMS §5](./WORKSTREAMS.md#5-interfaces-sketch); corpus covers terraform spam, mass move, combat, rejection, rebuild storm |
| FL-033 | Cross-browser determinism CI (Playwright chromium/firefox/webkit) | OPS | 5 | FL-032 | | identical checkpoint hashes in all 3 engines on every PR; job < 8 min |
| FL-034 | Perf HUD + bench scenes (`units300`, `terraform_path_2tick`) | OPS | 5 | FL-027, FL-018 | | exports JSON (frame p50/p95, tick p95, edit→field ticks); CI nightly trend |
| FL-035 | Worker clock + background tab handling (catch-up, away heartbeat) | SIM | 3 | FL-023 | | hidden tab for 30 s → resumes and catches up with identical hash |
| FL-036 | Terraform juice v0: dust puffs, debris chunks, camera nudge, placeholder thump SFX | REN | 5 | FL-026 | | playtesters rate feel; reduced-motion setting disables nudge |
| FL-037 | Sandbox map + scenario loader (JSON heightmap, bedrock lanes, 2 hubs) | CON | 3 | FL-009 | | 2 sandbox maps load; bedrock lanes verified by connectivity |
| FL-038 | Telemetry v0: local event log (edits, rejections, path rebuild cost) + opt-in export | OPS | 3 | FL-023 | | schema versioned per [ADR-0018](../adr/0018-telemetry-privacy-balance.md); gate metric "Dozer uses/10 min" computable |
| FL-039 | Per-PR preview deploys + playtest build channel | OPS | 3 | FL-002 | | every PR gets URL; playtest form linked in-build |
| FL-040 | Style target concept sheets (1 unit/faction, cliff, explosion, power) | ART | 5 | — | | signed-off concept sheet; in-engine target scheduled for v0.2 |

## Dependency order (critical chain)

`FL-003 → FL-004 → FL-013 → FL-015 → FL-016 → FL-017 → FL-018 → FL-034 (gate measurement)`
Parallel lanes from day 1: render (FL-024→027), UX (FL-029→031), OPS (FL-014, FL-032→033), art (FL-040).
