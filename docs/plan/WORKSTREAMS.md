# Workstreams — Swarm Execution Plan

How Faultline is built by parallel teams (humans and agents) without stepping on each other. Rule zero: **contracts land before implementations**, and the **golden-replay suite is the integration contract**.
Related: [ROADMAP](./ROADMAP.md) · [BACKLOG v0.1](./BACKLOG-v0.1.md) · [review](../design/review.md)

## 1. Workstreams

| ID | Workstream | Owner role | Owns (paths) | Publishes (contracts) | Consumes |
|---|---|---|---|---|---|
| WS-SIM | Sim Core | Sim lead (engine eng) | `packages/fixed`, `packages/sim` (ECS, tick, combat, economy, effects runtime) | `SimApi` (init/step/applyCommands/hash/snapshot), component SoA layouts, `SIM_VERSION`, render snapshot layout | protocol `Command`, content schemas |
| WS-TER | Terrain & Pathfinding | Gameplay/algorithms eng | `packages/sim/src/terrain`, `packages/sim/src/path` | `TerraformTxn`, `ChunkDirtyEvents`, connectivity graph, `FlowFieldService` | fixed math, SimApi tick hooks |
| WS-REN | Rendering & VFX | Graphics eng | `apps/client/src/render`, TSL shaders | `RenderBridge` consumer, quality tier API, pipeline warmup list | render snapshot layout, chunk dirty events, asset manifest |
| WS-NET | Netcode & Backend | Network/backend eng | `packages/protocol`, `server/` (relay, api), `apps/client/src/net` | `PROTOCOL_VERSION`, wire format, Go mirror, turn schedule, lobby/MM/replay HTTP APIs (OpenAPI) | SimApi (hash/snapshot), versions triplet |
| WS-CON | Content & Balance | Game designer + tools eng | `packages/content` | content schemas, `CONTENT_VERSION`, leader/unit/building/disaster/mode data, balance tables | effects runtime from WS-SIM |
| WS-UX | UX/UI & Onboarding | UI eng + UX designer | `apps/client/src/ui`, `apps/client/src/input`, tutorial scripts | input map/rebind schema, HUD view-models, tutorial script DSL | SimApi events, content strings, telemetry API |
| WS-AI | AI Opponent | AI eng | `packages/ai` (new, v0.2) | `AiPlayer` (state → commands), difficulty profiles | SimApi read-only view, protocol `Command`, content |
| WS-OPS | Tooling / CI / Perf | Build & perf eng | `.github/`, `tools/` (bench, golden replays, map editor), `apps/client/src/perf` | golden-replay corpus, determinism matrix, perf budgets as CI checks, release scripts | everything (read-only) |
| WS-AUD | Audio | Audio designer + client eng (part-time) | `apps/client/src/audio`, `assets/audio` | sound event catalog (`sfx.*` ids), mix buses | sim events stream, content `sfxId` fields |
| WS-ART | Art Pipeline | Tech artist + 2 artists | `assets/`, `tools/asset-pipeline` | asset manifest (glTF/KTX2/Draco), atlas layout, LOD rules, style target | quality tier spec from WS-REN |

Package boundaries (from brief): `apps/client` · `packages/fixed` · `packages/sim` · `packages/content` · `packages/protocol` · `server/` (Go `github.com/orteez/faultline/server`). New in v0.2: `packages/ai`. Each package's public API is its `src/index.ts`; deep imports are lint errors.

## 2. Dependency graph

```mermaid
graph LR
  FIX[packages/fixed] --> SIM[packages/sim]
  CON[packages/content] --> SIM
  PROTO[packages/protocol] --> SIM
  PROTO --> GO[server/internal/protocol]
  SIM --> TER[terrain + path]
  TER --> SIM
  SIM --> AI[packages/ai]
  CON --> AI
  SIM -->|render snapshot| REN[client render]
  SIM -->|events| UX[client UI/input]
  SIM -->|events| AUD[client audio]
  ART[asset manifest] --> REN
  UX -->|commands| PROTO
  PROTO --> NET[client net]
  NET <--> RELAY[server/cmd/relay]
  RELAY --> API[server/cmd/api]
  OPS[golden replays + CI] -.verifies.-> SIM
  OPS -.verifies.-> NET
  OPS -.verifies.-> REN
```

Leaf-first order: `fixed` → `protocol` + `content` schemas → `sim` → everything else.

## 3. Collision avoidance (contract-first protocol)

| Mechanism | Rule |
|---|---|
| Contracts first | `packages/protocol` (Command union, codec, `PROTOCOL_VERSION`) and `packages/content` schemas merge **before** any consumer work in a milestone. Changes to them need an RFC-PR approved by both producer and one consumer owner. |
| Golden replays = integration contract | `tools/golden/*.replay` (seed + command log + versions + expected hashes at tick N). Any PR that changes a hash must bump `SIM_VERSION`, regenerate goldens in the same PR, and carry label `sim-change`. CI fails otherwise. |
| Ownership | `CODEOWNERS` per path above; a workstream never edits another's paths without that owner's review. |
| Version gates | `SIM_VERSION`, `PROTOCOL_VERSION`, `CONTENT_VERSION` are checked constants; CI diff detects unbumped changes ([ADR-0013](../adr/0013-versioning-and-release.md)). |
| Stubs & fakes | Every contract ships a fake (`FakeSim`, `FakeRelay`, `FakeContent`) so consumers start on day 1. |
| Small PRs, trunk-based | ≤ 400 lines, behind feature flags; rebase daily; conventional commits; changesets per package. |
| Agent swarm rules | One ticket = one branch = one agent; agent may only touch paths listed in the ticket; must run `pnpm typecheck && pnpm test && pnpm lint` (+ `go test ./...` for server) before handing back; never regenerate goldens without `sim-change` ticket. |
| Shared files | Root configs (`package.json`, `tsconfig.base.json`, `biome.json`, CI) owned by WS-OPS only. |
| Determinism lint | Biome/grit rules ban `Math.random`, `Date`, `performance.now`, float trig, `for..in`, `Object.keys` in `packages/sim` ([ADR-0003](../adr/0003-deterministic-lockstep-simulation.md)). |

## 4. Parallelism per milestone

| Milestone | Contracts that must land first (wk) | Then in parallel |
|---|---|---|
| v0.1 | protocol v1 commands (move/attack/terraform/stop), render snapshot layout, golden format (wk 1) — **delivered by scaffold** | WS-SIM ECS+combat · WS-TER HPA*/flow fields/connectivity · WS-REN chunk mesh + instancing + interpolation · WS-UX camera/select · WS-OPS determinism CI + bench · WS-ART style-target sketches |
| v0.2 | content schemas v2 (buildings, sockets, LP/CE, disasters), `AiPlayer` interface, sim event stream schema (wk 6) | WS-SIM economy/powers · WS-CON Vanguard + Terra/Rook data · WS-AI skirmish AI · WS-REN toon/strata/VFX · WS-UX HUD/tutorial · WS-AUD v1 · WS-ART style target + Vanguard · WS-NET relay hardening (off-path) |
| v0.3 | wire framing + turn schedule + reconnect protocol, snapshot format (wk 14) | WS-NET lockstep client + relay + lobby · WS-SIM snapshot/restore · WS-CON Verdant+Mara · WS-ART Verdant · WS-UX net-state UX · WS-OPS bot-match soak |
| v0.4 | team/alliance schema, AI difficulty profile schema (wk 22) | WS-CON 3 leaders · WS-AI ladder · WS-TER allied protections · WS-ART map 3 |
| v0.5 | account/MM/ranked HTTP OpenAPI, telemetry schema v2 (wk 28) | WS-NET MM + accounts + headless re-sim · WS-CON disasters · WS-UX chat/report · WS-REN 3v3 perf |
| v0.6 | quality-tier spec, portal adapter interface (wk 34) | WS-REN tiers/warmup · WS-UX a11y/l10n/touch · WS-OPS PWA/portal builds · WS-AUD final mix |

## 5. Interfaces (sketch)

| Contract | Shape (summary) | Owner |
|---|---|---|
| `SimApi` | `create(seed, contentHash, mode) → Sim`; `step(turn: Turn)`; `hash(): u32`; `snapshot(): Uint8Array`; `restore(buf)`; `events(): SimEvent[]` | WS-SIM |
| `RenderSnapshot` | SoA: `ids:u32[]`, `x,y,z:i32[]` (Q16.16), `facing:u16[]`, `type:u16[]`, `hp:u16[]`, `flags:u32[]`, `tick:u32`, `dirtyChunks:u16[]` | WS-SIM → WS-REN |
| `Command` | tagged binary ~20 B: `{player:u8, tick:u32, kind:u8, entities:varint[], target:i32×2, arg:u16}` | WS-NET |
| `Turn` | `{tick:u32, commands:Command[], inputDelay:u8}` server-stamped | WS-NET |
| Content | `LeaderDef`, `PowerDef{cost:{ce}, cooldownTicks, telegraphTicks, effects:Effect[]}`, `Effect = terraform|setTerrain|damage|status|spawn` | WS-CON |
| `AiPlayer` | `think(view: SimReadView, tick) → Command[]` (deterministic, seeded) | WS-AI |
| Golden replay | `{versions:{sim,proto,content}, seed, mode, commands:Turn[], checkpoints:{tick,hash}[]}` | WS-OPS |
