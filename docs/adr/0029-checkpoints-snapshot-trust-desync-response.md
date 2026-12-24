# ADR-0029: Checkpoint semantics, verified snapshots and desync response

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-SIM
- **Related:** Amends [ADR-0003](0003-deterministic-lockstep-simulation.md) (desync detection),
  [ADR-0010](0010-netcode-transport-relay.md) §5 and [ADR-0014](0014-replays-snapshots-reconnect.md) §2–§3 and §5;
  [ADR-0021](0021-desync-divergence-diagnosis.md), [ADR-0028](0028-match-tickets-and-session-identity.md),
  findings F6–F9 in the [architecture review](../design/arch-review-v0.4.md)

## Context

Checkpoint hashes are how we learn that lockstep broke, and snapshots are how a player gets back in. Both have gaps.

**Detection misses desyncs on fast connections.** A client that has run `T` ticks reports `HASH{tick: T}`. It can do so
as soon as it has `TURN(T-1)`, when the relay's `nextTurn` is exactly `T`. `Room.ReportHash` rejects
`h.Tick >= r.nextTurn`, so any hash that arrives within the 50 ms before the next turn is dropped with a debug log. Two
clients that sent *different* hashes at every checkpoint for 16 s produced **0** desync messages when they replied
immediately. With a 120 ms delay, every checkpoint was caught. Better networks have worse detection. `WIRE.md` says only
"after simulating `tick`", which allows both readings. `StoreSnapshot` has the same boundary.

**Resume can hang.** The relay omits `resumeSnapshot` when it has none, which is always true in the first 60 s. The
client buffers turns until that message arrives. In a test, 600 of 600 turns after such a reconnect stayed buffered.

**Snapshots are not verified.** The client captures its *current* tick rather than the requested one, so the tick is
often not a checkpoint and its hash is compared with nothing. The relay cannot tell whether the bytes match the claimed
hash, and the receiving client does not check either. One bad upload can break another player's reconnect.

**Spectators may get no usable snapshot.** The relay keeps only the newest one. If it is newer than the spectator's
delayed position, the spectator replays from tick 0, and after 20 minutes the turn ring no longer reaches back that far.

**The response is undecided.** ADR-0003 says a desync ends the match. ADR-0010 says casual matches continue and outliers
resync. The code does neither: it shows a notice and both sides play on in different games.

## Decision

**A checkpoint `T` is the state after exactly `T` ticks. The relay accepts it from the moment a client could have
computed it, a snapshot is usable only at an agreed checkpoint, and a desync always ends in a resync or an ended match.**

1. **Semantics.** `HASH{tick: T}` covers the state after ticks `0..T-1`, before `TURN(T)` is applied. This matches
   `sim.tick` and the golden format. Valid when `T % hashInterval == 0` and `T <= nextTurn`. The same bound applies to
   snapshots. `WIRE.md` states it with an example.
2. **No silent drops.** The relay exports counters for rejected hashes, and for checkpoints judged with fewer reports
   than connected humans. Rejections log at `warn`.
3. **Snapshot capture.** `snapshotRequest{tick}` names a future checkpoint. The worker captures on reaching exactly that
   tick, reusing its automatic 600-tick capture where the ticks line up.
   - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* The relay requests no snapshots.
4. **Snapshot trust.** The relay holds an upload as *pending* until its checkpoint is judged, and keeps it only if the
   hash agrees. The receiver deserializes, recomputes `stateHash()` and compares it with the hash the relay sent. On a
   mismatch it reports `snapshotRejected`, and the relay deletes that snapshot and retries with an older one.
   - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* No client loads another client's state. The hash check could be passed by altered state, so uploads are refused.
5. **Retention.** The relay keeps the last four verified snapshots, plus every turn since the oldest of them. An `FLS1`
   snapshot measured 113 KB raw and 4.5 KB gzipped early in a match. The replay log is stored separately and is never
   evicted (ADR-0030).
   - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* The relay keeps no snapshots; it keeps every turn.
6. **Resume framing.** After a resume or spectate `welcome`, the relay **always** sends `resumeState{tick, hash, data}`.
   `data` is null when there is no snapshot, and the client then builds tick 0 from the descriptor (ADR-0026).
   - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* `data` is always null. A client refuses anything else.
7. **Handing control back.** `caughtUp` carries a checkpoint tick and hash. The relay returns the slot to the human only
   if the hash matches the judged value. Today it ignores both fields.
8. **Desync response**, the same for casual and ranked:

   | Situation at checkpoint `T` | Response |
   | --- | --- |
   | Strict majority agrees (2v2, 3v3) | Outliers get `resumeState` from the last verified snapshot before `T`; the AI holds the slot until `caughtUp` |
   | Same slot diverges again in the match | The slot stays with the AI; in ranked it is an ADR-0017 L2 loss |
   | No strict majority (every 1v1) | The match ends as no contest |

   *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* An outlier rebuilds from tick 0, not from a snapshot.

   In every case each client uploads its report automatically, with the state dump (ADR-0021) and last snapshot. The
   current report is sent only when the player clicks a button, and omits commands and state.

New and changed control messages go into the shared `PROTOCOL_VERSION` 3 bump. `SIM_VERSION` does not change.

## Alternatives considered

1. **Have clients delay hashes by a tick or two.** Would hide the boundary bug. *Rejected because* it keeps the ambiguity
   and still depends on timing.
2. **Run the sim beside the relay to verify snapshots.** *Rejected because* ADR-0010 keeps the relay free of game state.
   A hash check by the receiver gives the same assurance at no server cost.
   - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* This reason does not hold: the hash check does not give that assurance.
3. **Always end the match on desync.** Simplest. *Rejected because* one faulty client would end a six-player match.
4. **Resync 1v1 matches from one player's state.** *Rejected because* with two disagreeing clients nobody knows who is
   right, and picking one rewards a modified client.

## Consequences

**Positive**

- The "0 desyncs in 100 matches" gate becomes meaningful. **Results gathered on fast connections before this fix do not
  count as evidence.**
- Reconnect, refresh and spectating share one framing that works at any tick.
- A malicious snapshot can waste a retry but cannot corrupt a match.
  - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* This is false; see that ADR's context.

**Negative / costs**

- Fixing detection may reveal desyncs that already exist.
- A strict majority of colluding clients can still outvote an honest one. Ranked re-simulation covers that case.
- The relay holds up to about 0.5 MB of snapshots per match, more late in large games.

## Verification

- Relay unit tests at `T = nextTurn - 1`, `nextTurn` and `nextTurn + 1`.
- Socket test: two zero-latency clients with different hashes get `desync` at the first checkpoint.
- Reconnect E2E on the real relay at ticks 200 (no snapshot), 2,000 and 24,500. Each regains control with equal hashes.
- A snapshot with one flipped byte is rejected by the receiver, and the resume succeeds from an older one.
- A spectator who joins at minute 21 reaches the delayed live tick.
- One corrupted client in a 2v2 is resynced once, then replaced by the AI on the second divergence.

## Revisit when

- Snapshots pass 300 KB gzipped at the entity cap (ADR-0014 budget).
- More than 1% of matches use the resync path. That means a determinism bug, not a policy problem.
