# ADR-0030: Relay-owned match lifecycle, results and durable replay delivery

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-OPS
- **Related:** Amends [ADR-0011](0011-go-backend-services.md) (draining);
  [ADR-0010](0010-netcode-transport-relay.md), [ADR-0014](0014-replays-snapshots-reconnect.md),
  [ADR-0017](0017-anti-cheat-ranked-integrity.md), [ADR-0027](0027-canonical-replay-container.md),
  [ADR-0028](0028-match-tickets-and-session-identity.md), [ADR-0029](0029-checkpoints-snapshot-trust-desync-response.md),
  finding F10 in the [architecture review](../design/arch-review-v0.4.md)

## Context

The relay runs no simulation (ADR-0010), so it does not know when a match is over. A room ends only when every player
socket has closed and a 30 s grace timer fires. As a result:

- Turns keep flowing after a win for as long as anyone looks at the score screen.
- No component records who won. Ranked, ratings and balance statistics all need that.
- The replay is built at room shutdown from the reconnect ring, which holds 24,000 turns. A match longer than 20 minutes
  loses its opening, and the file does not say so.
- Upload is one attempt in a goroutine with a 5 s timeout. If it fails, the replay is gone.
- On `SIGTERM` the relay closes every room at once and exits. Nothing waits for the upload goroutines. ADR-0011 calls for
  draining for up to 25 minutes, so today every deploy ends live matches.

## Decision

**We will give each room an explicit state machine that ends on a result agreed by the clients, and we will treat the
replay as data that must be stored before the room is released.**

```
forming ──all slots agree at tick 0──▶ running ──▶ ended(result) ──▶ stored ──▶ released
   └──60 s without a full, agreed room──▶ released          (every end path passes through `ended`)
```

1. **Result agreement.** The outcome is deterministic, so every honest client reaches it on the same tick. On match end
   each client sends `matchResult{tick, winnerTeam, reason, hash}`, before any `HASH` for a later tick. The relay accepts
   a result when a strict majority of the quorum sent the same values. The quorum is every connected human, plus every
   disconnected one the AI has not yet taken over, so a brief drop cannot hand the decision to whoever is left.
   - A claim is refused if its tick is 0 or older than the newest judged checkpoint, or if the tick is a checkpoint and
     the hash differs from the judged value or from the sender's own report.
   - A claim is discarded, and the match keeps running, once most connected humans have sent hashes for later ticks
     without sending the same result.
   - If a claim still stands 10 s after it was made and no majority agrees, the result is `unresolved`. Ranked treats that
     as no contest and queues a re-simulation. While a disconnected human still awaits takeover, the deadline waits for it
     (at most the 10 s silence timeout longer).
2. **Other endings.**

   | Ending | When |
   | --- | --- |
   | `abandoned` | no human connected for 30 s |
   | `desync` | ADR-0029 §8 ends the match |
   | `time_limit` | 72,000 ticks (60 minutes), so no room lives forever |
   | `relay_shutdown` | the drain deadline passes |

3. **After the end** the relay stops the turn clock, keeps sockets open for 60 s for chat pings and rematch, then closes
   with code 1000.
4. **Replay log.** Non-empty turns and judged checkpoints go to an append-only log, separate from the reconnect ring.
   At 3 commands/s per player and about 20 B each, a 60-minute 3v3 is about 1.3 MB. Each player's command budget is at
   most the replay cap (16 MiB), less 1 MiB of framing headroom, divided by the slot count.
5. **Durable delivery.** At `ended` the relay writes the FLR file (ADR-0027) to a local spool directory, then sends the
   result and replay to the api with the service credential. It retries with exponential backoff and deletes the file
   only after a 2xx, or a 409 from an earlier attempt that did succeed. A 400, 404 or 413 cannot succeed on retry, so
   those files move to a dead-letter directory inside the spool for an operator. A restarted relay resumes its spool.
   In the api, only the relay's uploads and signed-in players' first desync report of a known match are protected from
   eviction. Other player uploads and reports have small quotas of their own and are evicted first.
6. **Draining.** On `SIGTERM`: `/readyz` returns 503, new rooms are refused, running rooms continue for up to 25 minutes,
   then the rest end as `relay_shutdown`. The process exits when the spool is empty or 30 s after the last room ends. The
   platform's kill timeout must be longer than the total. A second signal skips the wait but still writes the spool.
7. **Metrics.** Rooms by state, endings by reason, spool depth and age, and upload failures.

`matchResult` joins the shared `PROTOCOL_VERSION` 3 bump.

## Alternatives considered

1. **Run a headless sim per match to detect the end.** *Rejected because* it reverses ADR-0010 and costs CPU for each
   live match, to learn something every client already knows.
2. **Trust the first report.** *Rejected because* one modified client could claim a win. Majority agreement already
   covers 2v2 and 3v3, and a lying 1v1 client cannot turn its claim into a win while its opponent is in the quorum.
3. **Let clients upload results and replays to the api.** *Rejected because* they can forge or withhold them.
4. **Stream each turn to object storage.** *Deferred:* it would survive a relay crash, but adds a dependency to the 50 ms
   loop. ADR-0010 already accepts losing matches on a crash.

## Consequences

**Positive**

- Match results exist as data, which unblocks ratings, statistics and rematch.
- Deploys stop ending matches, and replays survive an api outage.
- Every room has a bounded lifetime.

**Negative / costs**

- Relays need a small writable disk. A host lost with files in its spool loses those replays.
- Rolling deploys take up to 25 minutes per instance.
- In 1v1, one client is not "most" of two: a losing client can withhold or falsify its report, even mid-match. That gives
  `unresolved` until ranked re-simulation decides.

## Verification

- Room unit tests with the injected clock cover each transition and ending, including disagreement, a late report, a
  bogus claim and a claim during a brief disconnect.
- A 30-minute simulated match produces a replay whose first turn is present and whose `finalHash` a Node re-sim matches.
- With the api down for 2 minutes at match end, the replay still arrives exactly once.
- `SIGTERM` during a live match: the match finishes, the replay is stored and the process exits 0.
- `loadgen` soak (ADR-0025): rooms and memory return to baseline after 1,000 matches.

## Revisit when

- Relay crashes affect more than 0.1% of matches (the ADR-0010 failover trigger).
- Matches regularly exceed 45 minutes, or a mode needs more than 60.
