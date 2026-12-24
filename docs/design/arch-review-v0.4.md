# Architecture review — v0.4 (2026-12-21)

Reviewed at commit `9453b89` on `feat/v0.4-factions-teamplay-ai-ladder` (PR #9): `SIM_VERSION` 6, `PROTOCOL_VERSION` 2.
Related: [ADR index](../adr/README.md) · [ROADMAP](../plan/ROADMAP.md) · [GDD review](review.md)

## Verdict

The deterministic core is in good shape and supports the game we want. **Online play is not ready for the v0.4 closed
beta.** The weak part is the area around the sim: how clients agree on a match, prove who they are, recover, and record
what happened. Each piece has unit tests, but no automated test runs the client against the real relay.

Fix F1–F9 before inviting players. ADR-0026, 0028 and 0029 cover them and should share one `PROTOCOL_VERSION` 3 bump.

## Status on `feat/v0.4-online-hardening`

The findings below describe commit `9453b89`. F1–F12 are addressed on this branch; F13 (online bots, ADR-0032) is not yet.
Still open: the arena balance and match-length gates; the two long ADR-0029 checks in a browser (reconnect at tick
24,500 and spectating at minute 21); and snapshot verification, which cannot see a change outside `stateHash()`: an
altered `baseHeights` byte is accepted and changes later terraform costs.

### Desync gate rerun (2026-12-23, `eac1525`)

`pnpm --filter @faultline/determinism-e2e test:desync-gate`: **0 desyncs in 100 matches.** All 4,900 checkpoint hashes
agreed between the two browsers of each match, and the relay rejected no hashes.

- Half the matches mixed Chromium, Firefox and WebKit; half were 1v1 and half co-op with two hosted bots.
- Each ran 2,400 ticks (2 minutes) with chaos disasters and the arena's `rush` bot playing both human slots.
- Not covered: full-length matches, a bad network, or real Safari. It ran on one Linux machine.
- The gate's other half, 10k bot matches a night, is `scripts/bot-match-gate.ts` in the Nightly workflow.

## Findings

*Reproduced* means a script showed it against the real sim, client class, or relay and api binaries. *Read* means it
comes from the code only.

| # | Severity | Finding | Evidence | ADR |
| --- | --- | --- | --- | --- |
| F1 | Blocker | Clients build the match from their own URL (leader, disasters, map). Different choices give a different game from tick 0 | Reproduced: `0xf4ed05e2` vs `0xdb855e58` | [0026](../adr/0026-authoritative-match-descriptor.md) |
| F2 | Blocker | Replays omit map, leaders and teams, so a real match replays as a different one. Playback checks neither versions nor hashes | Reproduced: tick 0 `0xe15414de` vs `0x225dd0fd` | [0027](../adr/0027-canonical-replay-container.md) |
| F3 | Blocker | A player can take the opponent's slot using their own ticket | Reproduced | [0028](../adr/0028-match-tickets-and-session-identity.md) |
| F4 | Blocker | With ticket verification on, reconnecting fails 60 s after the ticket was issued | Reproduced: `bad_token` | 0028 |
| F5 | High | Anyone can overwrite a stored replay. Spectators cannot join a verified relay | Overwrite reproduced; spectators read | 0028 |
| F6 | Blocker | The relay discards hashes from low-latency clients, so desyncs go unseen | Reproduced: 0 alerts in 16 s of mismatches | [0029](../adr/0029-checkpoints-snapshot-trust-desync-response.md) |
| F7 | High | A reconnect before the first snapshot (60 s) hangs | Reproduced: 600 of 600 turns stuck | 0029 |
| F8 | High | Snapshots are never checked against their hash; late spectators can lack history | Read | 0029 |
| F9 | High | After a desync both sides keep playing. ADR-0003 and ADR-0010 disagree on what should happen | Reproduced: turns continue | 0029 |
| F10 | High | The relay never learns the result, drops the opening of matches over 20 minutes from replays, and ends live matches on deploy | Read | [0030](../adr/0030-relay-match-lifecycle.md) |
| F11 | High | API state has no expiry or limits. Players who left the queue still get matched | Read | [0031](../adr/0031-staged-backend-persistence.md) |
| F12 | Medium | Fog of war is missing, though ADR-0005, 0006, 0014 and 0017 depend on it. Four powers require vision, and the sim never checks it. No milestone lists fog | Read | [0033](../adr/0033-deterministic-fog-of-war.md) |
| F13 | Medium | Two AIs with no recorded roles; bots cannot play online | Read | [0032](../adr/0032-ai-execution-tiers.md) |

F6 also weakens earlier evidence. Any "zero desyncs" result from a local or fast connection may be a false pass, so the
v0.3 gate (0 desyncs in 100 matches) needs to be run again after the fix.

## What works well

- **Core boundaries hold.** `sim` depends only on `fixed`, `content` and `protocol`, and none of them has a third-party
  runtime dependency. `Room` is pure logic with an injected clock.
- **Determinism guards work.** Golden replays, the banned-API test, version checks, the cross-browser CI job and
  `fl replay diff` all exist and run.
- **Performance has room.** `fl bench sim` with 400 entities: p95 1.09 ms against a budget of 8 ms.
- **Snapshots are small.** `FLS1` was 113 KB raw and 4.5 KB gzipped at tick 1,000.

## Checks run

| Check | Result |
| --- | --- |
| `pnpm typecheck`, `pnpm lint` | pass (6 lint warnings) |
| `pnpm test` | **706 of 708 pass** |
| `pnpm fl golden check`, `pnpm fl versions check --base origin/main` | pass |
| `go vet ./...`, `go test ./...` | pass (without `-race`) |
| Cross-browser E2E | not run |

The two failures are timing limits, not wrong results:

- `packages/map/test/properties.test.ts`: the generated-map round trip exceeds the 5 s timeout. It also fails on its own.
- `packages/sim/test/locomotion.test.ts`: p95 was 10.9 ms against 8 ms in the full parallel run. It passes on its own.
  Wall-clock limits belong in the bench, not in a parallel unit suite.

## Accepted ADRs compared with the code

| ADR | Gap |
| --- | --- |
| 0001 | `adr-lint` was never written. `SIM_VERSION` 5 and 6 and `PROTOCOL_VERSION` 2 shipped without a new ADR. The index listed four Accepted ADRs as Proposed (fixed with this review) |
| 0003, 0010 | Contradictory desync policy (F9) |
| 0005 | `MAX_ENTITIES` is 4,096, not 8,192. The hash is FNV-1a, not xxhash32. System order differs from the table |
| 0008 | Telegraphed edits are applied when they land. Staged, time-sliced transactions do not exist |
| 0010 | Input delay uses smoothed RTT + 2 × variance, not the p90 formula. Pings are every 1 s, not 500 ms |
| 0011 | No Postgres, object storage, shards or draining; HMAC instead of Ed25519 (0028, 0030, 0031) |
| 0012 | `rankedComebackCapPct` is defined but nothing reads it |
| 0013 | No release channels, no tags, no hosted old sim builds |
| 0014 | Relay writes JSON, not `.flr`. A page refresh does not resume the match |
| 0015 | The shell size budget only warns. No quality-tier adaptation or perf baseline in CI |
| 0016 | No service worker |
| 0017 | No re-simulation worker (planned for v0.5). Rate limit is 20/s with burst 40, not 40/s with burst 60 |
| 0020, 0022, 0025 | No workflow has a schedule, so none of the nightly runs exist |
| 0020, 0023 | Accepted after this review; editor smoke, visual tests, nightly corpus and real-Safari job are still missing |

Small numeric differences are fine to keep. Record them in the next ADR that touches the area.

## Roadmap position

The v0.4 features exist, but its exit gate is not met. A quick arena run with Hard bots on procedural maps (6 seeds per
ordered pairing, 180 matches, 60 per leader) gave:

| Leader | Kade | Terra | Rook | Vex | Sylva | Mara |
| --- | --- | --- | --- | --- | --- | --- |
| Win rate | 85% | 70% | 65% | 35% | 25% | 20% |

- The gate is 45–55% for each leader. Every Vanguard leader is above it and every Verdant leader below it, which points
  to a faction-level cause before individual leaders.
- Median match length was 5.6 minutes. The v0.2 gate asks for 11–15 against Normal.

The sample is small and measures bots, not people. Per ADR-0019, use it to choose what to investigate. Adding fog will
change these numbers, so avoid fine tuning before ADR-0033 is decided.

## Suggested order

1. **Test the real path.** Add an E2E job with two browsers and the real Go relay and api. It would have caught F1, F3,
   F4 and F6.
2. **Protocol 3.** Build ADR-0026, 0028 and 0029 together. The F6 fix is a small bound change that can go first.
3. **Record and recover.** ADR-0027, then ADR-0030.
4. **Run the beta safely.** ADR-0031 limits and expiry. Then repeat the v0.3 desync gate.
5. **Before v0.5 balance work.** Decide ADR-0033. ADR-0032 is needed for online co-op.
6. **Housekeeping.** Fix the two timing tests, add a nightly workflow, write `adr-lint`, and build the missing parts of 0020 and 0023.
