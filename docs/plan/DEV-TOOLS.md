# Developer tools

This page lists every tool in the repo, with one line of usage each. All of them run on Node 22 using built-in type
stripping, so there is no build step. Rules for agents are in [AGENTS.md](../../AGENTS.md) (forwarded by `CLAUDE.md`,
`GEMINI.md`, and `.github/copilot-instructions.md`) and the human workflow is in
[CONTRIBUTING.md](../../CONTRIBUTING.md).

## `fl`: developer CLI (`packages/devkit`, `@faultline/devkit`)

Run it as `pnpm fl <command>` from the repo root, or as `node packages/devkit/bin/fl.mjs <command>`. `pnpm fl --help`
prints the full usage. Most commands accept `--json`.

| Command | Usage |
|---|---|
| `fl new <leader\|power\|unit\|building\|disaster> <id>` | `pnpm fl new unit vg_mortar --role artillery`: scaffolds a typed entry with TODO stats into `packages/content/src`, validates it and prints next steps. It refuses duplicate ids. `--dry-run` previews the entry. A power needs `--leader <id> --slot 0..3` |
| `fl content table` | `pnpm fl content table [--only units] [--md\|--csv\|--json]`: balance tables (DPS, HP and DPS per 100 supply, power effects) |
| `fl content validate` | `pnpm fl content validate`: runs the content validator and prints `CONTENT_VERSION` |
| `fl content diff <ref>` | `pnpm fl content diff origin/main [--md]`: field-level content changes, and whether `CONTENT_VERSION` changed |
| `fl replay run <file>` | `pnpm fl replay run r.json [--ticks N] [--every N]`: headless replay (`.json` or `.flr`) that prints periodic and final hashes, ticks/s, and any mismatch with recorded hashes |
| `fl replay diff <a> <b>` | `pnpm fl replay diff a.json b.json [--json]`: desync divergence finder (ADR-0021) — bisects to the exact first divergent tick and diffs `dumpState()` fields (also accepts one replay + an ADR-0020 engine hash artifact) |
| `fl replay record` | `pnpm fl replay record --script cmds.json --seed 1 --ticks 600 --out r.json`: records a replay from a command script (supports `p0`, `hub1.x+12` and `p1.dozer` sugar; see `src/replay/script.ts`) |
| `fl golden check` | `pnpm fl golden check`: re-runs `packages/devkit/golden/*.json` and fails with "determinism changed: bump SIM_VERSION and run `pnpm fl golden update`" |
| `fl golden update` | `pnpm fl golden update [--force]`: re-records expected hashes after a `SIM_VERSION` bump. It refuses when the version was not bumped |
| `fl golden create` | `pnpm fl golden create <name\|script.json> [--force]`: adds (or re-records) a golden replay. Names: `terraform-spam`, `mass-move`, `ffa-4p`, `rebuild-storm` (scenarios in `src/replay/scenarios.ts`) and `combat`, `rejection` (scripts in `golden/scripts/`) |
| `fl versions` | `pnpm fl versions [--json]`: the SIM/PROTOCOL/CONTENT triple, the Go protocol mirror, and every package version |
| `fl versions check` | `pnpm fl versions check --base origin/main`: CI guard that fails when sim/fixed code changed without a `SIM_VERSION` bump, when wire files changed without a `PROTOCOL_VERSION` bump (TS and Go, including `control.ts`; exempt only with the `Wire-Format: unchanged` or `Wire-Format: ignorable-message` commit trailer and the proof of ADR-0013 §2), when TS and Go disagree, or when content changed while goldens still record the old `CONTENT_VERSION` |
| `fl bench sim` | `pnpm fl bench sim [--entities 400] [--ticks 1000]`: p50/p95/p99 tick time. Exits 1 if p95 ≥ 8 ms (ADR-0015) |
| `fl sim …` | `pnpm fl sim <match\|batch\|sweep\|compare> … [--json]`: forwards to `@faultline/arena` (below) |

## `fl sim` / arena: fast headless games (`packages/arena`, `@faultline/arena`)

These commands play real matches with the real sim and content, many times faster than real time. Agents should use
them for balance and AI questions and pass `--json`.

| Command | Usage |
|---|---|
| `fl sim match` | `pnpm fl sim match --seed 1 --json`: one match → result, duration, final hash, stats |
| `fl sim batch` | `pnpm fl sim batch --json`: many seeds → aggregate win rates and distributions |
| `fl sim sweep` | `pnpm fl sim sweep … --json`: vary a parameter and chart how outcomes move |
| `fl sim compare` | `pnpm fl sim compare … --json`: A/B outcome distributions before and after a change |

`devkit` imports arena lazily. If the package is absent, `fl sim` prints a clear message and exits 2. Run
`pnpm fl sim --help` for the authoritative flags.

## Map CLI: `faultline-map` (`packages/map`)

Run it as `pnpm --filter @faultline/map map <command>`.

| Command | Usage |
|---|---|
| `generate` | `… map generate --biome canyon --players 2 --seed 42 --size 128x128 --symmetry mirror-x --out m.fmap` |
| `validate` | `… map validate m.fmap`: errors, warnings, fairness score |
| `info` | `… map info m.fmap`: size, hash, object counts |
| `preview` | `… map preview m.fmap --out m.png [--scale 2]`: top-down PNG |
| `convert` | `… map convert m.fmap m.json`: converts between `.fmap` and `.json` |
| `build-starters` | `pnpm --filter @faultline/map maps:build`: regenerates `maps/` (the shipped starter maps; never hand-edit them) |

## Map editor (`apps/editor`, `@faultline/editor`)

`pnpm --filter @faultline/editor dev` starts the browser Map Builder at http://localhost:5174. `?map=<id>` opens a
starter map and `?webgl` forces WebGL2. It edits FMAP maps with live validation and exports `.fmap` and `.json`.

## Asset pipeline: `fl-assets` (`packages/asset-tools`)

Run it as `pnpm --filter @faultline/asset-tools fl-assets <command>`.

| Command | Usage |
|---|---|
| `optimize` | `fl-assets optimize in.glb --out out.glb [--textures auto\|ktx2\|none]`: dedup, prune, weld, quantize, meshopt |
| `budget` | `fl-assets budget [--json]`: checks every asset against `assets/budgets.json` and exits 1 on any violation (CI gate) |
| `manifest` | `fl-assets manifest [--emit dir] [--check]`: content-hashed manifest with load packs |
| `atlas` | `fl-assets atlas`: per-faction gradient atlases from art tokens |
| `placeholders` | `fl-assets placeholders [--contact-sheet]`: regenerates the procedural placeholder kit |

## Art tokens (`packages/art-tokens`)

`pnpm --filter @faultline/art-tokens gen` regenerates `generated/tokens.css` and `generated/tokens.json` from the
palettes, team colours, toon ramps and VFX tokens in `src/`. Import the tokens from `@faultline/art-tokens` or
`@faultline/art-tokens/tokens.css`, and never edit `generated/` by hand.

## Other

| Tool | Usage |
|---|---|
| LUT generator | `pnpm gen:lut`: regenerates `packages/fixed/src/lut.generated.ts` (a `SIM_VERSION` bump if the output changes) |
| Changesets | `pnpm changeset`: records a package change for the changelog |
| Relay | `cd server && go run ./cmd/relay`: lockstep relay on `RELAY_ADDR` (default `:8080`) |
| Relay loadgen (ADR-0025) | `cd server && go run ./cmd/loadgen --inprocess --matches 20 --duration 2s --json` (capacity & netem soak) |
| Client | `pnpm dev`: playable 1v1 demo at http://localhost:5173 (`?map=sunlit-canyon&leader=terra&ai=terraformer&perf`, `?replay=1` plays the FLR2 replay last opened from history or a file) |
| Fuzzing (ADR-0022) | `fast-check` properties run inside `pnpm test` (`protocol`, `map`, `devkit`); Go fuzzers: `cd server && go test -fuzz=FuzzDecodeBody ./internal/protocol` |
| Real-relay browser tests, locally | `pnpm --filter @faultline/determinism-e2e test:real-relay:parallel`: the whole suite in three groups at once, each with its own api, relay and client (`E2E_GROUPS=2` on a small machine; arguments go to Playwright, e.g. `--project=firefox`). CI runs `test:real-relay` in shards |
| Render bench (ADR-0024) | `pnpm --filter @faultline/determinism-e2e test -- --project=chromium test/bench-render.spec.ts` (`?bench=units300`, exports `artifacts/render-bench/chromium.json`) |
| Dev container / VS Code | `.devcontainer/devcontainer.json` (Node 22, pnpm, Go 1.24); `.vscode/` has extensions, format-on-save and launch configs (client in Chrome, Go relay) |
