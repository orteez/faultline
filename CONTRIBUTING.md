# Contributing to Faultline

Thanks for helping build Faultline. This guide covers setup, the daily workflows, and the rules that keep a
deterministic lockstep game in sync across browsers. AI agents should also read [AGENTS.md](AGENTS.md)
(forwarded by `CLAUDE.md`, `GEMINI.md`, and `.github/copilot-instructions.md`).

## Setup (2 commands)

```sh
corepack enable && pnpm install
pnpm typecheck && pnpm test
```

Requirements: Node 22 (see `.nvmrc`), pnpm 10 (via corepack), and Go 1.24 for `server/`. The dev container in
`.devcontainer/` has all three. VS Code users get recommended extensions and launch configs from `.vscode/`.

## Everyday workflows

| I want to…                                | Run                                                               |
| ----------------------------------------- | ----------------------------------------------------------------- |
| Play the client locally                   | `pnpm dev` (http://localhost:5173)                                |
| Run the relay                             | `cd server && go run ./cmd/relay` (`RELAY_ADDR`, default `:8080`) |
| Edit maps                                 | `pnpm --filter @faultline/editor dev` (http://localhost:5174)     |
| Run every check                           | `pnpm lint && pnpm typecheck && pnpm test`                        |
| Test one package                          | `pnpm vitest run --project @faultline/sim`                        |
| Format my changes                         | `npx biome check --write <paths>`                                 |
| Add a unit/leader/power/building/disaster | `pnpm fl new unit vg_my_tank --role mainTank`                     |
| See balance tables                        | `pnpm fl content table --md`                                      |
| See what content changed                  | `pnpm fl content diff origin/main`                                |
| Check determinism                         | `pnpm fl golden check`                                            |
| Check version bumps                       | `pnpm fl versions check --base origin/main`                       |
| Benchmark the sim                         | `pnpm fl bench sim --entities 400`                                |
| Simulate many matches                     | `pnpm fl sim batch --json` (`@faultline/arena`)                   |

All the tools are listed in [docs/plan/DEV-TOOLS.md](docs/plan/DEV-TOOLS.md).

### Changing the simulation

1. Make the change in `packages/sim` or `packages/fixed`, following the determinism rules in
   [ADR-0003](docs/adr/0003-deterministic-lockstep-simulation.md) and [ADR-0004](docs/adr/0004-fixed-point-math-and-prng.md).
2. Run `pnpm fl golden check`. If the hashes changed, bump `SIM_VERSION` in `packages/sim/src/constants.ts`, then run
   `pnpm fl golden update`, and commit the updated goldens in the same PR with the label `sim-change`.
3. If the hashes changed and you did **not** intend to change results, you have a determinism bug. Bisect it with
   `pnpm fl replay run packages/devkit/golden/<file>.json --every 1`.

### Changing the wire protocol

Bump `PROTOCOL_VERSION` in **both** `packages/protocol/src/version.ts` and the Go mirror in `server/internal/protocol`.
Then regenerate the protocol golden vectors and run `go test ./...`.

A change needs no bump only if every mix of old and new peers still works as before.
[ADR-0013](docs/adr/0013-versioning-and-release.md) §2 lists the three cases and the proof that each one needs.

### Changing content

Content is data (ADR-0012). `CONTENT_VERSION` is a hash and updates itself. Use `pnpm fl new …` to scaffold entries,
then `pnpm fl content diff origin/main` to review. Every power must have a counter.

## Commits and PRs

- **Conventional Commits** for PR titles (we squash-merge): `feat(sim): …`, `fix(client): …`, `perf(render): …`,
  `content(units): …`, `docs: …`, `chore: …`, `test: …`. Use the package or area as the scope.
- **Changesets:** every PR that changes a package needs a changeset (`pnpm changeset`). Docs-only and test-only PRs use
  the `no-changeset` label instead.
- **Small PRs:** ≤ 400 lines where possible, one ticket per branch, rebased on `main` daily.
- **PR template:** `.github/pull_request_template.md` asks for a summary, ADRs touched, versions bumped
  (SIM / PROTOCOL / CONTENT, plus a changeset), perf impact against the ADR-0015 budgets, and a test plan. Fill it in
  completely. Reviewers check the version boxes against `pnpm fl versions check`.
- CI runs lint, typecheck, tests, build, Go vet/test, the golden-replay determinism guard and the version-bump check.

## Architecture decisions (ADRs)

Binding decisions live in [docs/adr](docs/adr/README.md). Write an ADR when you change a cross-package contract, add a
dependency to the deterministic core, choose between technologies, or alter a performance budget:

1. Copy `docs/adr/0000-template.md` to `docs/adr/NNNN-short-title.md`, using the next free number, and add a row to the
   index in `docs/adr/README.md`.
2. Open the PR with the status **Proposed**. Discuss it in the PR.
3. When it merges, the status becomes **Accepted**. If a later ADR replaces it, mark the old one
   **Superseded by ADR-XXXX**. Never delete an ADR.

See [ADR-0001](docs/adr/0001-record-architecture-decisions.md) for the full process.

## Code style

Biome handles formatting and linting (`pnpm lint`). TypeScript is strict ESM with `erasableSyntaxOnly`: no enums,
namespaces or parameter properties. Relative imports end in `.ts`. Tests live in `<pkg>/test/` and have their own
tsconfig project. Go code is formatted with `gofmt` and passes `go vet`.
