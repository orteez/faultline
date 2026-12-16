## Summary

<!-- What does this change and why? Link issues. Use a conventional-commit title (feat:, fix:, perf:, ...). -->

## ADRs touched

<!-- e.g. ADR-0010 updated (adaptive delay clamp). "None" if no architectural decision changed. New decisions need a new ADR in docs/adr. -->

- None

## Versions bumped

<!-- Any determinism-affecting sim change MUST bump SIM_VERSION. Any wire byte change MUST bump PROTOCOL_VERSION in TS and Go and regenerate server/internal/protocol/testdata/golden.json. Content data changes update CONTENT_VERSION (hash). -->

- [ ] `SIM_VERSION` (from → to):
- [ ] `PROTOCOL_VERSION` (from → to), TS + Go + golden vectors:
- [ ] `CONTENT_VERSION`:
- [ ] None of the above
- [ ] Changeset added (`pnpm changeset`) for user-facing package changes

## Perf impact

<!-- Budgets (ADR-0015): shell JS < 200 KB gz, TTI < 3 s, first match < 10 MB, 60 fps on a 2020 iGPU, sim tick < 8 ms p95, terrain edit + path invalidate < 2 ticks. Paste the CI bundle-size report diff and any bench numbers. -->

- Bundle size delta:
- Sim tick / frame time:

## Test plan

<!-- How was this verified? Unit tests, golden replays, manual play (browsers), netcode soak. -->

- [ ] `pnpm lint && pnpm typecheck && pnpm test`
- [ ] `cd server && go vet ./... && go test -race ./...` (if server touched)
- [ ] Determinism: golden replay hashes unchanged, or SIM_VERSION bumped
- [ ] Manually tested in: Chrome / Firefox / Safari
