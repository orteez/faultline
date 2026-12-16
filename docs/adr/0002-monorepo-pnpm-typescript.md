# ADR-0002: Monorepo with pnpm workspaces, TypeScript project references and a Go server module

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0010](0010-netcode-transport-relay.md), [ADR-0011](0011-go-backend-services.md), [ADR-0013](0013-versioning-and-release.md)

## Context

Faultline has five TypeScript code bases with strict dependency rules (a pure
deterministic sim must never import DOM or rendering code), a binary protocol that is
implemented twice (TypeScript client, Go relay), and shared versioning (`SIM_VERSION`,
`PROTOCOL_VERSION`, `CONTENT_VERSION`). Changes regularly span sim + protocol + client +
server in one PR (e.g. a new command opcode). Several agents work in parallel, so the
build must be fast, incremental and enforce boundaries mechanically rather than by
convention.

## Decision

One git repository, pnpm workspaces for TypeScript, a separate Go module under
`server/`. Node 22 LTS, TypeScript 5.x (strict, ESM only), `tsc -b` project references,
Vitest, Biome, Vite (client only).

```
faultline/
├─ apps/client/          Vite app: three.js renderer, input, UI, worker host (ADR-0006/0007)
├─ packages/fixed/       Q16.16 math, LUTs, isqrt, PRNG (ADR-0004). Zero deps.
├─ packages/content/     leaders/powers/units/buildings/disasters data + validator (ADR-0012)
├─ packages/protocol/    binary command codec, framing, PROTOCOL_VERSION, test vectors
├─ packages/sim/         deterministic ECS sim, terrain, pathing (ADR-0003/0005/0008/0009)
├─ server/               Go 1.24 module github.com/orteez/faultline/server
│  ├─ cmd/relay/         WebSocket lockstep relay
│  ├─ cmd/api/           matchmaking, accounts, replays (later)
│  └─ internal/protocol/ Go mirror of packages/protocol
├─ docs/{adr,plan,design}/
├─ scripts/              repo tooling (adr lint, sim purity check, LUT generators)
├─ pnpm-workspace.yaml   packages: ["apps/*", "packages/*"]
├─ tsconfig.base.json    strict settings shared by all projects
├─ tsconfig.json         solution file: references every project, files: []
└─ biome.json
```

**Allowed import direction** (enforced, cycles impossible):

```
fixed ◀── content ◀── sim ◀── client
  ▲                    │        │
  └──── protocol ◀─────┴────────┘
```

`fixed` and `protocol` depend on nothing internal. `sim` may import `fixed`, `content`,
`protocol` (command types only). Only `client` may import `three` or touch DOM types.

**TypeScript.** `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`,
`module/moduleResolution: "NodeNext"` for packages and `"Bundler"` for the client,
`target: "ES2022"`, `composite: true`, `declaration: true`. Per-project `lib`:

| Project | `lib` | Why |
| --- | --- | --- |
| fixed, sim, content, protocol | `["ES2022"]` | No `DOM`, no `WebWorker`: `document`, `performance`, `setTimeout` are type errors |
| client (main) | `["ES2022","DOM","DOM.Iterable"]` | Renderer and UI |
| client (worker entry) | `["ES2022","WebWorker"]` | Hosts the sim, owns timers |

Packages compile with `tsc -b` to `dist/` (ESM + `.d.ts`). For dev speed each package
`exports` a `"@faultline/source"` condition pointing at `src/index.ts`; Vite and Vitest
set that condition so HMR and tests never wait on `tsc`. `pnpm typecheck` runs
`tsc -b` over the solution (incremental `.tsbuildinfo`, target < 15 s warm).

**Tooling.**

- **pnpm 9** via `packageManager` in root `package.json` + Corepack; `.nvmrc` = 22.
  `pnpm-lock.yaml` committed; CI uses `--frozen-lockfile`.
- **Biome** for lint + format (one tool, ~100x faster than ESLint+Prettier on this
  size). `overrides` for `packages/{fixed,sim}/**` add `noRestrictedGlobals` and
  `noRestrictedImports` for the determinism ban list (ADR-0004).
- **Vitest** workspace mode; one config per package; `pnpm test` = `vitest run`.
  Determinism golden tests and Playwright cross-browser replays live in
  `packages/sim/test/` and `apps/client/e2e/` respectively.
- **Vite 6** for the client only: worker bundling (`new Worker(new URL(...), {type:"module"})`),
  code splitting for lazy-loaded old sim builds (ADR-0013), asset hashing.
- **Changesets** for package changelogs and versions (ADR-0013).

**Root scripts.**

```jsonc
{
  "typecheck": "tsc -b",
  "test": "vitest run",
  "lint": "biome check .",
  "format": "biome format --write .",
  "build": "tsc -b && pnpm --filter @faultline/client build",
  "bench:sim": "vitest bench --project sim",
  "check:purity": "tsx scripts/check-sim-purity.ts"
}
```

**Go.** `server/` is its own module (`go.mod`, Go 1.24), not a pnpm package. It mirrors
the protocol by hand (it is small and stable) and both sides test against the same
golden files in `packages/protocol/test-vectors/*.bin` + `*.json`. Go CI:
`cd server && go vet ./... && go test -race ./...`, `staticcheck`.

**CI** (GitHub Actions) runs path-filtered jobs in parallel: `ts` (typecheck, lint,
test, purity), `go`, `determinism` (Playwright chromium/firefox/webkit replay hashes),
`size` (bundle budgets, ADR-0015), `adr-lint` (ADR-0001). Target wall time < 8 min.

## Alternatives considered

1. **Polyrepo (client, sim, server separate).** *Rejected:* protocol and sim changes
   would need coordinated multi-repo releases; version skew is exactly the bug class
   (desync) we most fear.
2. **npm or Yarn workspaces.** *Rejected:* npm workspaces hoist loosely (phantom deps
   would let `sim` import `three` by accident); Yarn PnP fights some tooling. pnpm's
   strict symlinked `node_modules` makes undeclared imports fail.
3. **Nx / Turborepo.** *Rejected for now:* five packages do not need a task graph
   engine; `tsc -b` already gives incremental builds. Revisit if CI exceeds 10 min.
4. **ESLint + Prettier.** *Rejected:* slower, two configs, plugin churn. Cost: Biome
   lacks some custom-rule power, covered by `scripts/check-sim-purity.ts` (TS AST).
5. **Jest.** *Rejected:* slow ESM/TS story; Vitest shares Vite config and is faster.
6. **Bun or Deno runtime.** *Rejected:* Node 22 is what CI images, Playwright and the
   headless ranked validator (ADR-0017) target; avoid a second runtime.
7. **Generating Go protocol code from a schema (protobuf/flatbuffers).** *Rejected:*
   the protocol is ~15 message types with hand-packed bitfields; codegen adds a
   toolchain for little gain. Golden vectors give the same safety.

## Consequences

**Positive**
- Atomic cross-cutting PRs; one commit hash identifies a consistent client+server.
- Boundary violations are compile errors (wrong `lib`) or lint errors, not review nits.
- Warm `typecheck + test` in seconds; agents get fast feedback.

**Negative / costs**
- Two languages, two toolchains in CI; contributors need Node and Go installed.
- Hand-mirrored protocol can drift; mitigated only by the golden-vector tests.
- `"@faultline/source"` condition means dev runs source while prod runs `dist`; a
  `pnpm build && pnpm test:dist` job catches divergence before release.

## Verification

- Fresh clone: `corepack enable && pnpm i && pnpm typecheck && pnpm test && pnpm lint`
  succeeds in < 3 min on CI; `cd server && go test ./...` passes.
- A test fixture importing `three` from `packages/sim` fails `pnpm typecheck` or
  `pnpm lint`; a fixture using `document` in `packages/sim` fails `tsc -b`.
- Protocol golden vectors: every vector decodes identically in TS and Go (byte-equal
  re-encode). Adding an opcode without vectors fails CI.
- Warm incremental `pnpm typecheck` after a one-line sim change < 5 s.

## Revisit when

- CI wall time > 10 min or > 10 workspace packages (consider Turborepo caching).
- The Go protocol mirror causes a production mismatch (consider codegen).
- Biome gains plugin support that can replace `check-sim-purity.ts`.
