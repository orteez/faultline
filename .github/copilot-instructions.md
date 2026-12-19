# Faultline — GitHub Copilot Instructions

Read [AGENTS.md](../AGENTS.md) in full before making any changes — it is the canonical instruction set shared across all AI coding agents in this repository.

## Non-negotiable rules (quick summary)

- **Deterministic core (`packages/sim`, `packages/fixed`):** integers and Q16.16 fixed-point only (`@faultline/fixed`); no `Math.random`, `Date`, `performance.now`, float trig/sqrt/pow/log/hypot, `parseFloat`, `.toFixed`, `.toLocale*`, `crypto`, timers, `for…in`, or unordered `Object.keys` (enforced by `packages/sim/test/banned-apis.test.ts`). Randomness comes only from `sim.rngs.*`; iterate entities/players in ascending id order.
- **TypeScript conventions:** strict ESM, `erasableSyntaxOnly` (no `enum`, `namespace`, or constructor parameter properties), relative imports end in `.ts`. Import other packages by name (`@faultline/sim`), never deep paths. Do not add runtime dependencies to `fixed`, `sim`, `content`, or `protocol`.
- **Never hand-edit generated files:** `packages/fixed/src/lut.generated.ts`, `packages/art-tokens/generated/*`, `maps/*.fmap|json|png`, `packages/devkit/golden/*.json` (use `pnpm fl golden update`).
- **Version bumps (ADR-0013):** bump `SIM_VERSION` (`packages/sim/src/constants.ts`) on any hash-affecting sim/fixed change and run `pnpm fl golden update`; bump `PROTOCOL_VERSION` in both `packages/protocol/src/version.ts` and `server/internal/protocol` on wire changes; `CONTENT_VERSION` is a content hash (never edited by hand).
- **Required verification:** run `npx biome check --write <paths>`, `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm fl golden check` (if sim/fixed/content changed), `pnpm fl versions check --base origin/main`, and `(cd server && go test ./...)` (if `server/` or protocol changed). For sim/worker/bridge/client boot changes, also run `pnpm --filter @faultline/determinism-e2e test` and `node scripts/compare-replay-hashes.mjs artifacts/replay-hashes/*.json`.
- **Fast gameplay checks:** use `pnpm fl sim <match|batch|sweep|compare> --json` (`@faultline/arena`) rather than approximating combat or balance.
