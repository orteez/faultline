# ADR-0034: Rebuild online resumes from tick 0 instead of trusting a peer's snapshot

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** WS-NET, WS-SIM
- **Related:** Amends [ADR-0029](0029-checkpoints-snapshot-trust-desync-response.md) §3–§6 and §8, and
  [ADR-0014](0014-replays-snapshots-reconnect.md) §2, §3 and §5 (exact text below);
  [ADR-0013](0013-versioning-and-release.md), [ADR-0017](0017-anti-cheat-ranked-integrity.md),
  [ADR-0026](0026-authoritative-match-descriptor.md), [ADR-0030](0030-relay-match-lifecycle.md)

## Context

ADR-0029 lets one player upload an `FLS1` snapshot that another player loads. The receiver checks it by comparing
`stateHash()` with the hash the relay sent. ADR-0029 concludes that a malicious snapshot "can waste a retry but cannot
corrupt a match". **That is false, for three independent reasons.** All were reproduced on `SIM_VERSION` 7.

**1. The hash does not cover everything the snapshot carries.** We changed one random byte at a time, 24 per field, in
8 mid-match snapshots with fog, a disaster and a terrain revert active. Of 15,048 changes, 3,718 were accepted with a
matching tick and hash. We then changed whole uncovered fields in 8 other matches and played 700 more ticks.

| Snapshot field | `stateHash` covers it | Fixed by descriptor, map and content | Later hash divergence, whole field changed |
| --- | --- | --- | --- |
| `world.baseHeights` | No | Yes | 8/8 (terraform cost) |
| `chargeTerraform` | No | Yes | 8/8 |
| `maxTicks` | No | Yes | 8/8 (ends the match) |
| `allowUnitlessTerraform` | No | Yes | 6/8 |
| `mode` | No | Yes | 4/8 (population cap) |
| `padX`, `padY` | No | Yes | 6/8 (pad claims) |
| `cpX`, `cpY`, `cpR` | No | Yes | 6/8 (capture, sight) |
| `nodeX`, `nodeY` | No | Yes | 2/8 (extractors) |
| `disasters.biome` | No | Yes | 1/8 (disaster choice) |
| `seed`, `startingSupply`, config `disasters` and `biome` | No | Yes | 0/8: read only when a sim is built |
| `fog` | No, but a real change fails the bitset size check | Yes | Not reachable |
| `world.chunkRevision` | No; its copy `lastRev` is hashed one tick later | No, mutable | 8/8, within 10 ticks |
| `reverts[].old` | No | No, mutable | 2/2 matches that had a revert |
| Flow-field directions and their slot index | Only their checksum `sum`, which is never recomputed on load | No, mutable | 8/8 (unit steering) |
| `outcome.reason`, `outcome.tick` | No, only the winner | No, mutable | None: the sim is over, but the shown result is wrong |
| Allocator state | Yes; some altered bytes load as the same value | No, mutable | 0/23 |
| Width, height, player count, teams | Indirectly: sizes and the player table | Yes | Never accepted |
| Everything else: heights, terrain, flags, anchors, supply, entities, players, sockets, pad and node owners, control-point progress, pending effects, revert ticks and cells, disaster timers, other pathing data, visibility, reveals, PRNG streams | Yes | No, mutable | Never accepted |

Shipped content has no `reveal` effect, so reveals were injected by hand.

**2. The hash can be forged.** FNV-1a 32 detects accidents and is not a security function. A script raised a player's
supply from 778 to 9,000 and restored the original hash by changing six bytes of the unused root PRNG stream. It took
**0.14 s**, and the client's decoder accepted the result. Hashing more fields does not help.

**3. One client can vouch for its own snapshot.** When a 1v1 opponent has dropped and the AI holds their slot, the
relay judges checkpoints on one report. In a relay unit test it kept a snapshot whose hash only the uploader had
reported. That uploader needs no forgery: it can report the altered state's real hash.

**Honest clients.** Snapshots taken at the same tick were byte-identical in 90 of 90 comparisons after a resume and
6 of 6 after a tick-0 rebuild, pathing caches included. All were run in Node; engines were not compared byte by byte.

**Can the gap hide a real desync?** No case was found. The immutable fields come from the agreed descriptor and map.
`chunkRevision` reaches the hash one tick later. `reverts[].old` could in theory hide a difference that starts and is
overwritten between two checkpoints, until the revert runs. There is one related bug, though:

> **Separate bug, found here.** A Dozer edits terrain after pathing has updated for that tick. A snapshot taken at the
> end of that tick loses the pending change, because `pathKey` and the old portal graph are neither saved nor hashed.
> The restored hash matches, and the sim diverges **one tick later: 175 of 175 such restores**. The other 288 restores
> stayed equal. The Dozer-heavy test had this state on 0.6% of ticks. It needs its own fix.

**What a snapshot saves.** Rebuilding means running the full command log from tick 0. Bot matches, recorded and rerun on
a Ryzen 5 PRO 6650U laptop:

| Rebuild | 1v1, 18,000 ticks (15 min) | 3v3, 12,001 ticks, up to 110 entities |
| --- | --- | --- |
| Chromium | 0.45 s | 0.50 s |
| Chromium, CPU throttled 6× | 2.4 s | 2.9 s |
| Firefox | 0.62 s | 0.71 s |
| WebKit | 0.44 s | 0.44 s |
| All turns on the wire | 198 KB | 167 KB |
| Snapshot alone, raw → base64 | 287 KB → 382 KB | 403 KB → 537 KB |

The snapshot is larger than the whole turn log it replaces.

## Decision

**A client will never load simulation state that came from another client. Every online resume, resync and spectate
rebuilds tick 0 from the match descriptor and runs the relay's turn log.**

1. **Relay.** It stops sending `snapshotRequest`, refuses `snapshotUpload` and keeps no snapshots. `resumeState` always
   has `data: null`, `tick: 0` and `hash: 0`, followed by every turn from 0. That path exists today for matches with no
   snapshot yet. Spectators get turns up to their delayed position.
2. **Client.** Online code never passes received bytes to `deserializeSimState`. If `data` is not null, it answers
   `snapshotRejected`. An older relay then falls back to older snapshots and finally to tick 0.
3. **Hand-back is unchanged.** `caughtUp` must still match a judged checkpoint, so a wrong rebuild never gets control.
4. **`FLS1` stays for local use:** replay seeking, and the state attached to desync reports. A client loads only
   snapshots it made itself. `stateHash()` stays a desync detector and is not described as tamper protection.
5. **New fields** need no trust decision, because no peer data is loaded. Two tests guard this (see Verification).

**Text amended when this is accepted.** ADR-0029: §3 (capture on request), §4 (trust), the snapshot half of §5, the
non-null `data` case in §6, "from the last verified snapshot before `T`" in §8, the reason given for rejecting
alternative 2, and the consequence "A malicious snapshot can waste a retry but cannot corrupt a match". ADR-0014: the
upload in §2, steps 2–3 of §3, the snapshot in the §5 join flow, and "hash-verified snapshot is neutral" under
Alternatives. ADR-0029 §1, §2, §7 and the desync outcomes stay.

**Version bumps: none.** The sim, content and wire format do not change, so goldens and stored replays stay valid. The
unused snapshot messages can be deleted at the next `PROTOCOL_VERSION` bump.

## Alternatives considered

1. **(a) Extend `stateHash()` to all state.** Costs little: 0.02–0.06 ms for the gap fields and 0.23 ms for flow-field
   directions, on top of 0.13–0.30 ms per hash. *Rejected because* FNV-1a can still be forged and one client can still
   vouch for itself. It also needs a `SIM_VERSION` bump and new goldens, and locks out existing replays.
2. **(b) Rebuild immutable fields from the descriptor and hash only the mutable gaps.** Smaller than (a) and a good
   accuracy fix. *Rejected because* it has the same two holes, and still needs the `SIM_VERSION` bump.
3. **(c) A SHA-256 digest of the snapshot bytes, agreed through the relay.** Every client sends a digest, and the relay
   hashes the upload itself and keeps it if at least two clients agree. This works: honest bytes are identical, new
   fields are covered automatically, and SHA-256 takes under 0.3 ms. *Rejected for now because* it adds a message, a
   `PROTOCOL_VERSION` bump, a Go mirror and a voting rule to save about a second. A colluding majority could still plant
   state. **It is the fallback** if rebuilds become too slow.
4. **(d) Leave immutable fields out of the snapshot.** *Rejected because* the mutable gaps, forgery and self-vouching
   remain.
5. **All clients upload, and the relay compares bytes.** Needs no new message. *Rejected because* each client would send
   about 0.4–0.5 MB of base64 at once, on the same socket as its commands.
6. **(a) + (b) with a cryptographic state hash.** *Rejected because* it changes the sim, the wire and every golden, and
   one client can still vouch for itself.

## Consequences

**Positive**

- All three holes close, including against a colluding majority: there is no peer state to plant.
- Less code, less relay memory and no upload bursts. The Dozer bug can no longer break an online resume.

**Negative / costs**

- Rejoin time grows with match length and army size instead of staying flat. `fl bench sim` at 400 entities averages
  0.44 ms per tick, so 18,000 such ticks would take about 8 s here and about 47 s on a CPU six times slower. That is an
  extrapolation and a pessimistic one, since armies start small, but it misses ADR-0014's 5 s target.
- Bots fielded at most 116 entities. Human matches may be heavier. Real low-end devices were not measured.
- A client whose engine has a determinism bug will usually hit it again when it rebuilds, and then lose its slot to the
  AI. A snapshot from after the fault could have hidden the bug.

**What an attacker can still do**

- A lone 1v1 opponent, or a colluding majority, can report false hashes. The honest player is then refused control or
  replaced by the AI. They cannot be shown a false state.
- The relay is still trusted for the descriptor, turn order and turn contents.
- Map hacks remain possible (ADR-0017).

## Verification

- Relay unit test: over 5,000 ticks no `SnapshotRequestEvent` is emitted, an upload is refused, and `Rejoin`, resync and
  `SpectatorCatchUp` all return no snapshot and every turn from 0. Include the case with one remaining voter.
- Client test: `resumeState` with non-null `data`, including an unaltered valid snapshot, is refused and never reaches
  `deserializeSimState`.
- Real-relay E2E: resume at ticks 200, 2,000 and 24,500, and a spectator joining at minute 21. Each reaches equal hashes,
  and each player regains control.
- Rejoin budget: rebuilding a recorded 18,000-tick 3v3 takes ≤ 5 s in Chromium at 6× throttle. The E2E also resumes once
  at 6× throttle, because a claimed checkpoint may trail the live turn by only 100 ticks.
- Snapshot guard for local use: for every golden replay, restore at several ticks, run 300 more, and require
  **byte-identical** snapshots as well as equal hashes. This catches a field that is saved but not restored, or unhashed
  and divergent. Add ticks with a pending Dozer edit together with that bug's fix; they fail today.
- `pnpm fl golden check` and `pnpm fl versions check --base origin/main` pass with no bump.

## Revisit when

- p95 rejoin time in telemetry exceeds 5 s, or a mode allows matches over 30 minutes or 400 entities. Adopt (c).
- Something else needs to load a peer's state, such as shared save games.
