# Changesets

Faultline uses [Changesets](https://github.com/changesets/changesets) for package versions and changelogs.

- Add one with `pnpm changeset` in any PR that changes a package's behaviour.
- `pnpm version-packages` applies pending changesets (bumps versions, writes CHANGELOG.md files).
- The game itself (`@faultline/client`, root) follows SemVer `0.x` until launch; release tags are `vX.Y.Z`.
- Determinism/wire changes ALSO need the integer bumps, independent of SemVer:
  - `SIM_VERSION` (`packages/sim/src/constants.ts`) — any change that alters simulation results.
  - `PROTOCOL_VERSION` (`packages/protocol/src/version.ts` + Go mirror) — any change to `packages/protocol/WIRE.md`.
  - `CONTENT_VERSION` is computed automatically from content data.
