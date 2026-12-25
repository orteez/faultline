# AGENTS.md — working on Faultline as an AI agent

> **Single source of truth:** This file is the canonical instruction set for every AI coding agent working in this repo.
> OpenAI Codex, Cursor, Windsurf, Zed, OpenCode, and T3 Code read `AGENTS.md` directly; Claude Code loads it via
> [CLAUDE.md](CLAUDE.md) (`@AGENTS.md`); Gemini CLI / Antigravity loads it via [GEMINI.md](GEMINI.md) (`@./AGENTS.md`);
> GitHub Copilot loads [.github/copilot-instructions.md](.github/copilot-instructions.md) which summarizes the key rules
> and points here. Edit **only `AGENTS.md`** when updating shared agent rules.

Faultline is a browser RTS in which the terrain is a resource. Its gameplay runs on a **deterministic lockstep simulation**.
Read this file before you change anything. For humans, the same rules are in [CONTRIBUTING.md](CONTRIBUTING.md).
For a list of every tool, see [docs/plan/DEV-TOOLS.md](docs/plan/DEV-TOOLS.md).

## Repo map

| Path                                | What                                                                                       | Notes                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `packages/fixed`                    | Q16.16 fixed-point math, trig LUTs, isqrt, seeded PRNG                                     | Deterministic core. `lut.generated.ts` is **generated**: run `pnpm gen:lut` and never edit it by hand |
| `packages/sim`                      | Deterministic simulation: SoA ECS, heightfield, terraform, state hash, worker host         | Deterministic core. `SIM_VERSION` is in `src/constants.ts`                                            |
| `packages/content`                  | Leaders, powers, units, buildings, disasters as typed TS data, plus `validate()`           | `CONTENT_VERSION` is a hash of the data and is never edited by hand                                   |
| `packages/protocol`                 | Binary command codec, message framing, handshake, `PROTOCOL_VERSION`                       | The Go mirror is in `server/internal/protocol`                                                        |
| `packages/devkit`                   | The `fl` developer CLI: scaffolding, tables, replays, goldens, version guards, bench       | Golden replays are in `packages/devkit/golden/`                                                       |
| `packages/arena`                    | `@faultline/arena`: fast headless matches, batches, sweeps (`pnpm fl sim …`)               | See "Simulating games fast" below                                                                     |
| `packages/map`                      | FMAP map format, validator, generator, `faultline-map` CLI                                 | Starter maps in `maps/` are generated                                                                 |
| `packages/art-tokens`               | Art direction as code (palettes, team colours, ramps)                                      | `generated/` is produced by `pnpm --filter @faultline/art-tokens gen`                                 |
| `packages/asset-tools`              | `fl-assets` asset pipeline CLI (optimize, budget, manifest)                                |                                                                                                       |
| `apps/client`                       | Vite + three.js game client (WebGPU with a WebGL2 fallback)                                |                                                                                                       |
| `apps/editor`                       | Map Builder (Vite + three.js)                                                              |                                                                                                       |
| `tests/determinism-e2e`             | `@faultline/determinism-e2e`: cross-browser Playwright determinism & render-bridge harness | Runs golden replays and SAB/transfer checks in Chromium, Firefox, and WebKit (ADR-0020, ADR-0023)     |
| `scripts/compare-replay-hashes.mjs` | Cross-engine hash comparator comparing browser artifacts against Node (V8) and goldens     | Used by CI `determinism` job and local verification                                                   |
| `server/`                           | Go 1.24 module: `cmd/relay` (lockstep relay), `cmd/api`                                    |                                                                                                       |
| `docs/adr`                          | Binding architecture decisions                                                             | Read ADR-0003, 0004, 0005, 0012, 0013 and 0014 before touching the sim                                |
| `docs/art/style-target`             | Signed-off v0.1 style target concept sheets (units, strata cliff, VFX, power keyframe)     | Stored outside `assets/` so runtime asset budgets stay untouched                                      |
| `docs/plan`                         | Roadmap, workstreams, backlog, dev tools                                                   |                                                                                                       |

Each package's public API is its `src/index.ts`. Import other packages by name (`@faultline/sim`) and never by deep path.

## Commands

```sh
pnpm install                     # Node 22, pnpm 10 (corepack enable)
pnpm typecheck                   # tsc -b (project references)
pnpm test                        # vitest run (every package is a Vitest project)
pnpm test:perf                   # wall-clock budgets, serial (skipped by `pnpm test`)
pnpm adr:lint                    # docs/adr format, README index and links (ADR-0001)
pnpm vitest run --project @faultline/sim   # one package
pnpm lint                        # biome check .
npx biome check --write <paths>  # format + fix only the files you touched
pnpm build
cd server && go vet ./... && go test -race ./...

pnpm fl --help                   # developer CLI (packages/devkit)
pnpm fl golden check             # determinism guard
pnpm fl versions check --base origin/main

# Cross-browser determinism & render-bridge E2E (ADR-0020, ADR-0023)
pnpm exec playwright install --with-deps chromium firefox webkit
pnpm --filter @faultline/determinism-e2e test -- --project=chromium --project=firefox --project=webkit
node scripts/compare-replay-hashes.mjs artifacts/replay-hashes/*.json
```

### TypeScript conventions

- `erasableSyntaxOnly`: no `enum`, `namespace` or constructor parameter properties. Use `as const` objects together with a
  `type X = (typeof X)[keyof typeof X]`.
- Relative imports end in `.ts` (`import { World } from "./world.ts"`). Node 22 runs TS directly with type stripping.
- A package's `tsconfig.json` covers `src/` only. Tests go in `test/`, which has its own `test/tsconfig.json` project
  (copy `packages/sim`'s layout). Register new projects in the root `tsconfig.json` (owned by WS-OPS).
- Strict mode, ESM only, and no new runtime dependencies in `fixed`, `sim`, `content` or `protocol`.

## Determinism rules (packages/sim, packages/fixed)

Every client runs the same simulation from the same commands. Any divergence is a desync. In the deterministic core:

- **Integers and Q16.16 only.** Use `@faultline/fixed` for math. No float results feed back into state.
- **Banned APIs** (enforced by `packages/sim/test/banned-apis.test.ts`): `Math.random`, `Date`/`Date.now`,
  `performance.now`, `Math.sin|cos|tan|atan2|sqrt|pow|exp|log|hypot|…`, `parseFloat`, `.toFixed`, `.toLocale*`,
  `crypto.getRandomValues`, `setTimeout`/`setInterval`/`requestAnimationFrame`. Also avoid `for…in`, and do not rely on
  `Object.keys` order or Map/Set iteration order unless the keys were inserted in a deterministic order.
- **Randomness** comes only from the seeded per-system `Rng` streams (`sim.rngs.*`). Never add a new stream ad hoc. Fork ids
  are part of the sim contract.
- **Iteration order is fixed:** entities in ascending id order, players in ascending order, systems in the documented order.
- **Time is the tick counter** (20 Hz). Wall-clock time is allowed only in hosts and tools (`worker.ts`, devkit, client).
- Never hand-edit generated files: `packages/fixed/src/lut.generated.ts`, `packages/art-tokens/generated/*`,
  `maps/*.fmap|json|png`, `packages/devkit/golden/*.json` (use `pnpm fl golden update`).

## Version-bump rules (ADR-0013)

| Constant                                                                                   | Bump when                                                                                                                                | How to verify                                                                                   |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `SIM_VERSION` (`packages/sim/src/constants.ts`)                                            | **Any** change that can alter a state hash for the same seed and commands: sim or fixed code, constants, LUTs, PRNG use, iteration order | `pnpm fl golden check` fails → bump, then `pnpm fl golden update` in the same PR                |
| `PROTOCOL_VERSION` (`packages/protocol/src/version.ts` **and** `server/internal/protocol`) | Any change to wire bytes (fields, message types, encoding)                                                                               | Regenerate the protocol golden vectors, then `go test ./...`                                    |
| `CONTENT_VERSION`                                                                          | Never by hand: it is a hash of the content data                                                                                          | `pnpm fl content diff origin/main`; run `pnpm fl golden update` if goldens record the old value |

`pnpm fl versions check --base origin/main` enforces all three. It ignores comment-only and formatting-only edits.
A Go codec fix that changes no wire byte can use the `Wire-Format: unchanged` commit trailer instead of a bump (ADR-0013 §2).

## Contract-first package boundaries

- `protocol` and `content` schemas are **contracts**: they land before their consumers. Changing one needs the producer's
  and a consumer's sign-off (WORKSTREAMS §3).
- The golden-replay suite (`packages/devkit/golden`) is the integration contract for the sim.
- Consumers use public exports only. If you need something that is not exported, propose an export. Do not deep-import.
- Root configs (`package.json`, `tsconfig*.json`, `biome.json`, `.github/`) belong to WS-OPS. Report the change you need
  instead of making it.

## Working style

- **One ticket = one branch = one agent.** Touch only the paths your ticket lists.
- Conventional commits (`feat(sim): …`, `fix(devkit): …`, `content(units): …`). Add a changeset for package changes.
- Do not regenerate goldens unless the ticket is a `sim-change`.

### Verify before you finish

Run all of these and make sure they pass before you hand work back:

```sh
npx biome check --write <your paths>
pnpm typecheck            # or: npx tsc -b packages/<pkg> packages/<pkg>/test
pnpm test                 # at least your package plus anything that depends on it
pnpm lint
pnpm fl golden check      # if you touched sim/fixed/content
pnpm fl versions check --base origin/main
(cd server && go test ./...)   # if you touched server/ or the wire format
# If you touched sim/fixed/worker/bridge/client boot paths:
pnpm --filter @faultline/determinism-e2e test -- --project=chromium --project=firefox --project=webkit
node scripts/compare-replay-hashes.mjs artifacts/replay-hashes/*.json
```

Report what you ran and the results. If something fails for reasons outside your scope, say so explicitly.

## Simulating games fast

Use `@faultline/arena` through `pnpm fl sim` to answer gameplay questions ("does this balance change matter?", "is the
AI stuck?") quickly. It plays real matches headlessly with the actual sim and content, far faster than real time. Do not
write your own approximate combat model. Every subcommand accepts `--json`, which prints machine-readable output for
agents. Run `pnpm fl sim --help` for the exact flags.

| Command                                       | Use it to                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm fl sim match [--seed N] [--json]`       | Play one headless match and get the result, length, final hash and key stats |
| `pnpm fl sim batch [--games N] [--json]`      | Play many seeds and get aggregate win rates, durations and distributions     |
| `pnpm fl sim sweep [--param …] [--json]`      | Vary a parameter over a range and see how outcomes move                      |
| `pnpm fl sim compare [--base <ref>] [--json]` | Compare outcome distributions before and after a change (A/B)                |

Tips for agents: always pass `--json` and parse the output instead of scraping text. Keep batches small while iterating
and scale up to confirm. Record the seed of any interesting match and turn it into a replay with
`pnpm fl replay record`. If `pnpm fl sim` says that `@faultline/arena` is not installed, the package has not landed in
this checkout yet.

Related devkit commands:

```sh
pnpm fl replay run <file> [--ticks N]       # headless replay; periodic + final hashes, ticks/s
pnpm fl replay record --script cmds.json --seed 1 --ticks 600 --out r.json
pnpm fl bench sim --entities 400 --ticks 2000   # p50/p95/p99 tick time (budget p95 < 8 ms)
pnpm fl content table --only units --md    # balance tables
```
