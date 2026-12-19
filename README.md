# Faultline

**A fast browser RTS where the terrain is a resource.** Built on a 20 Hz deterministic lockstep simulation with a WebGPU / WebGL2 client, hierarchical flow-field pathfinding, a live Map Builder, and cross-browser determinism verification.

![Faultline style target keyframe](docs/art/style-target/leader-power-telegraph.png)

> _v0.1.0 style target keyframe — see [docs/art/style-target/README.md](docs/art/style-target/README.md) for all five signed-off concept plates._

## Status

**v0.1.0 Prototype — complete (`40/40` backlog tickets, `203 pts`).** Ready for v0.1.0 exit-gate playtest validation before beginning v0.2.0 Vertical Slice.

- Roadmap: [docs/plan/ROADMAP.md](docs/plan/ROADMAP.md)
- v0.1.0 Backlog: [docs/plan/BACKLOG-v0.1.md](docs/plan/BACKLOG-v0.1.md)
- World & Lore Bible: [docs/design/LORE.md](docs/design/LORE.md)
- Architecture Decisions (ADRs): [docs/adr/README.md](docs/adr/README.md)
- Developer Tools Reference: [docs/plan/DEV-TOOLS.md](docs/plan/DEV-TOOLS.md)

## What's built

- **Deterministic simulation (`@faultline/fixed`, `@faultline/sim`)**: Q16.16 fixed-point math, LUT trig, seeded per-system PRNG streams, SoA ECS (4k entities), state hashing, golden-replay suite (`SIM_VERSION 4`), and banned-API determinism lint guard.
- **Transactional terraforming & anti-wall-in**: 2 m heightfield cells, 8 elevation levels, 16×16 chunks, bedrock lanes, 15 m hub/anchor zones, level cost scaling, incremental region connectivity validation, and Dozer raise/lower/ramp with deterministic damage interrupt.
- **Hierarchical pathfinding**: chunk portal graph (HPA*) per movement class, LRU-cached flow fields, invalidation on terrain edits, and time-sliced rebuilds.
- **Browser client (`@faultline/client`)**: Vite + three.js (`WebGPU` with `?webgl` / WebGL2 fallback), lock-free 3-slot triple-buffered `SharedArrayBuffer` render bridge when `crossOriginIsolated` and zero-copy transferable `ArrayBuffer` pool otherwise, tick interpolation, dirty-chunk remeshing with strata/fresh-dirt tint, instanced units, RTS camera, selection/control groups, terraform preview ghost, dust/debris/camera-nudge/SFX juice, Perf HUD (`?perf` / `F3`), opt-in telemetry v0, and lazy-loaded playtest feedback badge.
- **Map Builder & starter maps (`@faultline/map`, `@faultline/editor`)**: `.fmap` binary/JSON format, validator, procedural generator, 4 validated starter maps in `maps/`, and browser editor with live validation and Playtest handoff.
- **Content, art tokens & asset pipeline (`@faultline/content`, `@faultline/art-tokens`, `@faultline/asset-tools`)**: typed leader/power/unit/building/disaster data with `CONTENT_VERSION` hashing, CIEDE2000-verified colorblind palettes, procedural placeholder glTF kit, brotli wire budgets, and content-hashed manifest.
- **Headless arena & CLI (`@faultline/arena`, `@faultline/devkit`)**: `pnpm fl` developer CLI for scaffolding, balance tables, replay recording/running, golden checks, version guards, benchmarks, and fast headless match batches/sweeps.
- **Cross-browser determinism & CI (`@faultline/determinism-e2e`, `.github/workflows/`)**: Playwright Web Worker determinism and SAB/transfer bridge suite across Chromium, Firefox, and WebKit, `scripts/compare-replay-hashes.mjs`, per-PR preview deploys, and `main` playtest channel.
- **Backend (`server/`)**: Go 1.24 lockstep WebSocket relay (`cmd/relay`) and API service (`cmd/api`) mirroring `packages/protocol` (`PROTOCOL_VERSION 1`).

## Quick Start

Requirements: **Node 22+**, **pnpm 10** (`corepack enable`), and **Go 1.24** (for `server/`).

```sh
corepack enable && pnpm install

# Game client (transferable ArrayBuffer bridge, matches portal embeds)
pnpm dev                                # http://localhost:5173

# Game client with COOP/COEP headers (SharedArrayBuffer triple-buffer bridge)
FAULTLINE_COI=1 pnpm dev

# Map Builder editor
pnpm --filter @faultline/editor dev     # http://localhost:5174

# Go lockstep relay (optional)
cd server && go run ./cmd/relay         # RELAY_ADDR defaults to :8080
```

Useful client query flags: `?webgl` (force WebGL2), `?perf` (open Perf HUD; also toggle with `F3`), `?seed=<n>`, `?map=playtest`, `?debug`.

## Repository Map

| Path                                | Description                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `apps/client`                       | Browser RTS client (Vite + three.js WebGPU/WebGL2)                                        |
| `apps/editor`                       | Browser Map Builder (`.fmap` / `.json` editing and live validation)                       |
| `packages/fixed`                    | Q16.16 fixed-point math, trig LUTs, `isqrt`, PCG32 PRNG                                   |
| `packages/sim`                      | Deterministic 20 Hz simulation, heightfield, terraform, pathing, worker host              |
| `packages/content`                  | Leaders, powers, units, buildings, disasters, validator, `CONTENT_VERSION`                |
| `packages/protocol`                 | Binary command codec, wire framing, `PROTOCOL_VERSION` (mirrored in Go)                   |
| `packages/map`                      | FMAP map format, generator, validator, `faultline-map` CLI                                |
| `packages/art-tokens`               | Faction/leader/biome palettes, toon ramps, VFX tokens                                     |
| `packages/asset-tools`              | `fl-assets` CLI: optimize, budget gate, manifest, placeholder kit                         |
| `packages/devkit`                   | `fl` CLI: scaffolding, tables, replays, goldens, version guards, bench                    |
| `packages/arena`                    | `@faultline/arena`: fast headless matches, batches, sweeps, A/B compare                   |
| `tests/determinism-e2e`             | Playwright cross-browser golden-replay and render-bridge E2E harness                      |
| `scripts/compare-replay-hashes.mjs` | Compares browser replay hashes against live Node (V8) and goldens                         |
| `server/`                           | Go relay (`cmd/relay`), API (`cmd/api`), and protocol mirror                              |
| `maps/`                             | Generated starter maps (`sunlit-canyon`, `crystal-marsh`, `snow-ridge`, `overgrown-city`) |
| `assets/`                           | Budgets, content-hashed manifest, and procedural placeholder kit                          |
| `docs/`                             | ADRs, design/lore docs, roadmaps, backlog, and v0.1 style target concept sheets           |

## Verification & Developer Commands

```sh
pnpm lint                               # Biome format + lint check
pnpm typecheck                          # TypeScript project references (tsc -b)
pnpm test                               # Vitest across all packages and apps
pnpm build                              # Build every package and app
cd server && go vet ./... && go test -race ./...

pnpm fl golden check                    # Determinism guard (6 golden replays)
pnpm fl versions check --base origin/main   # SIM / PROTOCOL / CONTENT version check
pnpm fl bench sim --entities 400 --ticks 2000
pnpm fl sim batch --seeds 20 --json     # Headless arena match batch
pnpm assets:budget                      # Runtime asset & pack wire-size gate
pnpm maps:validate                      # Verify starter maps regenerate byte-identically

# Cross-browser determinism & render-bridge E2E (Chromium, Firefox, WebKit)
pnpm exec playwright install --with-deps chromium firefox webkit
pnpm --filter @faultline/determinism-e2e test -- --project=chromium --project=firefox --project=webkit
node scripts/compare-replay-hashes.mjs artifacts/replay-hashes/*.json
```

## Contributing & AI Agents

Human contributors: see [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/plan/DEV-TOOLS.md](docs/plan/DEV-TOOLS.md).

AI coding agents share a **single canonical instructions file**: **[AGENTS.md](AGENTS.md)**. Provider-specific entrypoints stay thin so rules never drift:

| Provider / Tool                                        | Entrypoint                                                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| OpenAI Codex, Cursor, Windsurf, Zed, OpenCode, T3 Code | [AGENTS.md](AGENTS.md) (read directly)                                                             |
| Claude Code                                            | [CLAUDE.md](CLAUDE.md) (`@AGENTS.md` import)                                                       |
| Gemini CLI / Antigravity                               | [GEMINI.md](GEMINI.md) (`@./AGENTS.md` import)                                                     |
| GitHub Copilot                                         | [.github/copilot-instructions.md](.github/copilot-instructions.md) (summary + link to `AGENTS.md`) |

Update shared agent rules in `AGENTS.md` only.
