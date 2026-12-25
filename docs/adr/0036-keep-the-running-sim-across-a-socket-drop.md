# ADR-0036: Keep the running sim across a socket drop and send only the missed turns

- **Status:** Proposed
- **Date:** 2026-12-24
- **Deciders:** WS-NET, WS-SIM
- **Related:** Builds on [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md) ("A client may keep its own state") and
  amends its decision sentence, §1 and §3; [ADR-0010](0010-netcode-transport-relay.md) §4,
  [ADR-0013](0013-versioning-and-release.md) §2, [ADR-0014](0014-replays-snapshots-reconnect.md) §3,
  [ADR-0028](0028-match-tickets-and-session-identity.md) §3,
  [ADR-0029](0029-checkpoints-snapshot-trust-desync-response.md) §8,
  [ADR-0030](0030-relay-match-lifecycle.md), [ADR-0032](0032-ai-execution-tiers.md).
  Number 0035 is reserved for a shelved draft on batching history turns.

## Context

When a player's socket drops while the page stays open, the client replaces its running sim with tick 0 and runs the
whole match again. Late in a 25-minute match that takes 3–5 s on a laptop. Under ADR-0034's slowest CPU proxy, even a
12-minute match took 26–72 s. Yet the page still holds a correct sim that lacks only the turns sent while it was away.

This ADR covers connection recovery only. It gives the losing side nothing, and changes no game rule. A page reload
loses the sim and is out of scope.

### What the code does today

Paths: `net/` is `apps/client/src/net/`, `relay/` and `wsserver/` are under `server/internal/`.

| Fact | Where |
| --- | --- |
| Every `resumeState` with null `data` calls `sim.rebuild` | `net/online-session.ts:194` |
| A resume queues `welcome`, `resumeState{currentTurn: N}`, then turns `0 .. N-1`. The writer sets `next = 0` | `wsserver/server.go:613`, `wsserver/delivery.go:184` |
| `TurnsFrom(dst, from, to)` already serves any starting turn, and the log keeps every turn | `relay/room.go:479` |
| `Rejoin`, queueing the history and registering the connection happen under one `dispatchMu`, so no live turn falls between | `wsserver/server.go:537–603` |
| A reload and a socket drop send the same `hello`. The relay cannot tell them apart | `net/relay-client.ts:571` |
| A slot diverged while its client is away gets no resync, only `minCatchUp` and the AI | `relay/checkpoint.go:197` |
| A claim whose hash differs from the judged one is refused silently. The client is never told | `relay/checkpoint.go:258`, `wsserver/server.go:740` |
| `_highestTurnTick` jumps to `currentTurn - 1` before those turns arrive | `net/relay-client.ts:776` |
| Turns buffered before `resumeState` are sorted, but nothing checks for gaps, then or later | `net/relay-client.ts:770` |
| The relay ignores unknown query parameters. It already reads `match` and `players` | `wsserver/server.go:421` |

## Decision

**After a socket drop, the client will keep its sim and ask for turns from the first one it has not received, with an
optional query parameter on the relay URL. The relay answers from there, or from 0. The first turn that arrives tells
the client which. No message changes and no version is bumped.**

### 1. Asking and answering

```
client:  GET /ws?match=ID&from=F        then the same hello{resume: true, resumeToken} as today
relay:   welcome, resumeState{currentTurn: N}, TURN(S), TURN(S+1), …      S is F or 0
```

- **`F` is the next tick the page expects**, counted as each turn is handed to the sim worker, in order. It is not
  `highestTurnTick`, which would claim turns that never arrived, and not the sim's tick, since the worker may still
  have turns queued. `F` lives in memory only: in `sessionStorage`, a reload or a duplicated tab would claim a sim it
  does not have. The client leaves it out when it is 0 or the sim may not be kept (§3).
- **The relay uses `F` only if** the connection is a resume or a spectator, `F` is a plain decimal with
  `0 < F ≤ N`, and the slot is not marked `mustRebuild` (§2). `N` is the delayed position for a spectator. In every
  other case, including a malformed value or a client claiming to be ahead, `S = 0`. It never rejects for `from`.
- **The client decides on the first turn after a `resumeState` that follows a `welcome`:**

| First tick | Meaning | Client does |
| --- | --- | --- |
| `F` | Accepted | Keeps the sim. If nothing was missed, this is simply the next live turn |
| 0 | The relay refuses, or is older than this ADR | Rebuilds from tick 0, as today |
| Anything else | A bug | Stream failure (§3) |

- A `resumeState` **without** a `welcome` before it is a desync resync. It always rebuilds from 0.
- From then on every turn must have the expected tick, live turns included. The buffer-and-sort path goes: the relay
  sends `resumeState` before any turn, and TCP keeps the order.

**In the relay** the change is one field: `outItem` carries `from`, and the writer sets `next = from` instead of 0. The
hand-over to live turns does not change.

### 2. When the client's own state is trustworthy

A kept sim ran the relay's turns, in order, without a gap. That is exactly what justified trusting it a moment before
the drop, so a drop alone needs no new proof. Four rules cover the rest:

1. **The slot is still the player's** (away for less than the 10 s silence timeout). Control was never lost. The client
   reports hashes and is judged as before. Hashes computed or in flight during the drop would be lost, and a 1v1
   checkpoint would then wait 200 ticks and be judged on one report. So a client that keeps its sim **sends its stored
   hashes again for the last 200 ticks before `F`**. The relay already ignores a repeated report.
2. **The AI holds the slot.** Control returns as today: a `caughtUp` or `HASH` at most 100 ticks old, not older than
   `minCatchUp`, that equals the judged checkpoint.
3. **A kept sim that fails that check is wrong, and must be told.** The relay marks a slot `kept` when it accepts `F`,
   and clears the mark on hand-back or resync. If a claim from a `kept` slot differs from the judged hash, now or once
   the checkpoint is judged, the relay runs the existing `divergeLocked`: a resync from tick 0, and a second divergence
   locks the slot. It sends no `desync` broadcast, because the claim is not a vote and must not end a 1v1 or put a banner
   on the opponent's screen. It logs the event and counts it. `Room.CaughtUp` must return events for this.
4. **The relay found a divergence.** `divergeLocked` sets `mustRebuild`, and only a hand-back clears it. While it is
   set, every resume starts at 0. This covers a client that dropped before the verdict, or before its resync arrived.
   Queueing the resync must not clear the mark, because that frame can be lost.

**Accepted gap.** If the AI holds every human slot, the first to return is believed without a comparison
(`relay/checkpoint.go:268`). With a rebuild, a sim that went wrong just before the drop would have been repaired. With
a kept sim it could become the reference. A lone human against bots is in that position for the whole match anyway. It
needs a divergence that no judged checkpoint caught, followed by every human being away for more than 10 s.

### 3. Fallback, bounded

Two flags per page and match. Both only ever go from false to true, and `caughtUp` does not reset them.

| Flag | Set by | Effect |
| --- | --- | --- |
| `neverKeep` | A stream failure (unexpected tick), an unprompted `resumeState`, or any error from the sim worker | `from` is left out for the rest of the match |
| `gaveUp` | A stream failure while `neverKeep` is already set | The client closes the socket and shows the existing failure screen with "Reload" |

- A stream failure closes the socket and reconnects at once, without `from`. A worker error while the kept sim is
  catching up does the same. On a healthy connection it only sets the flag, so the next drop rebuilds.
- A page therefore makes at most one forced rebuild of its own, plus at most one resync per verdict from the relay,
  which locks the slot on the second.
- An ordinary drop is not a failure. Retries go on with backoff until the relay answers, as today. They now make progress:
  each attempt starts where the last one stopped, so a flapping link no longer restarts from 0. This also holds for a
  reload's rebuild that is interrupted, since its half-built sim is the page's own.
- **There is no limit on absence.** The log goes back to tick 0, so the missed turns are always cheaper than all turns.

**Reconnect sooner.** Attempts start 0.5, 1.5, 3.5, 7.5 and 11.5 s after a drop if each fails at once. A network that
returns after 8 s thus waits until after the AI takeover. The step is capped at 2 s, with ±20% jitter, and the browser's
`online` event triggers an attempt immediately.

### 4. The sim and the player's input

- **While disconnected** the worker runs the turns it already has, then stalls as lockstep requires. It never guesses
  ahead: there is no local prediction. The last frame stays, and the camera and selection work. The terraform
  preview is a view of the last snapshot and has no effect on the sim.
- **Orders given while disconnected are dropped, not queued.** `submit` already returns false. Sending them seconds
  later would act on a battle that has moved on. The client must not play the usual confirmation for them. An order
  sent just before the drop either reached the log, and comes back in its turn, or is lost. It is never sent twice.
- **Input delay.** The client applies `welcome.inputDelayTicks` to the sim. Today it stores the value but does not
  forward it, so a change made during the drop is missed until the next one.
- **Worker.** One new worker message, `resume{target}`, sets the catch-up target without replacing the sim. `caughtUp`
  reports the last checkpoint at or before the target. A kept sim may already be **past** that checkpoint, so the hash
  comes from the worker's recorded checkpoints. Waiting to step onto it, as a rebuild does, would never report.
- **AI takeover** is a `playerControl` command in the log. It applies on its tick like any other, in the kept sim too,
  and so do the AI's actions, which the sim computes itself. After hand-back, `playerControl{human}` arrives in the next
  turn. If control returned while the client is still a few ticks behind, that turn is simply later in its queue.
- **Bots** hosted by this client stop at the drop and start only on a new `botHost`, as today. None runs while a
  catch-up target is set.

### 5. Other situations

| Situation | Behaviour |
| --- | --- |
| Match ends during the drop | Unchanged: `match_ended`, and the client says so. The final turns are not served, so the kept sim does not reach the end |
| Match decided before the drop | The client sends its stored `matchResult` again after `welcome`, as today. `rebuilding` still holds the deadline, for at most 30 s |
| Relay draining | Running rooms accept resumes, `from` included |
| Relay restarted | Rooms are in memory, so `match_not_found`. The kept sim cannot continue |
| Tab hidden | The worker keeps running. Browsers may delay the page's reconnect timer, so a hidden tab may return late. No absence limit makes that safe |
| Spectator | Same `from`, checked against the delayed position. A refreshed ticket is no obstacle. Spectators report no hashes, so a wrong view is no more detectable than today |
| Several quick drops | Each resume gets a new `F` and token. The old token stays valid until the client speaks (ADR-0028), so a lost `welcome` is harmless |
| Two tabs on one slot | Unchanged: the newer connection replaces the older, whose token then fails. Each tab's `F` describes its own sim |
| Socket stalls but never closes | Not a resume. The missing turns arrive on the same socket |
| First connection drops before `welcome` | **Not covered.** There is no sim to keep. The fix is about identity: the relay would have to give a claimed, unconfirmed slot to whoever presents the ticket again. It needs its own decision under ADR-0028 |

### 6. What the player sees

1. **Disconnected:** the frozen world with the existing "Reconnecting…" banner, plus "orders are not being sent". The
   full-screen cover appears only if a catch-up was already running.
2. **At most 100 turns missed (5 s):** nothing more. The sim runs them in normal mode, as after a short stall.
3. **More than 100:** the worker's catch-up mode, which mutes old sounds and effects. The progress screen counts from `F`
   to `N` and keeps its rule of showing only after 300 ms. On a laptop a 10 s drop should not show it.
4. **AI holds the slot:** the existing takeover badge until control returns.

### 7. Security

- `from` selects a suffix of the turns this connection would get anyway. Spectators stay behind their delay. A wrong
  `F` can only harm the client that sent it, and its hashes are still judged.
- Slot and identity come from the resume token alone. `from` is not a secret, so it may appear in access logs.
- **Dropping on purpose gains nothing.** Turns keep coming, the army stands idle for 10 s and then only defends.
  Returning faster makes that penalty shorter, but never better than staying connected.
- A lone lying opponent can already keep a returning player from control. Rule 3 lets them cause one extra rebuild, not
  show a false state.

### 8. Versions and deployment

**No bump** of `PROTOCOL_VERSION`, `SIM_VERSION` or `CONTENT_VERSION`. A bump exists to separate peers that would misread
each other, and here none can:

| Client | Relay | Result |
| --- | --- | --- |
| New | New | Missed turns only |
| New | Old | The parameter is ignored, turns start at 0, the client rebuilds |
| Old | New | No parameter, turns start at 0 |

The changed worker files are outside the sim-version rule (`packages/devkit/src/versions.ts:73`). `fl versions check`
does not look at the URL, so this is stated openly rather than left for it to miss: **reviewers must agree that an
ignorable URL parameter is not a "wire format change" under ADR-0013 §2.** `WIRE.md` §1 will document it, which gives a
warning, not a failure. Deploy the relay and client in either order.

**From the shelved batching draft (0035), nothing needs to be shared**, because there is no bump to share. Its rule that
each turn must have the expected tick is adopted here, and needs no wire change. Batches, `REPLAY_PROTOCOL_MIN` and
deleting the snapshot messages wait for a bump that something else requires. If that comes, `from` could move into
`hello` in the same change, but need not.

**A stored snapshot later.** A client could one day save its own state and, after a reload, ask for turns from that
tick. The relay side would be the same. Whether storage that a user can edit counts as "own state" is left open.

**Text amended when this is accepted.** ADR-0034 (decision sentence, §1, §3), ADR-0014 §3, `WIRE.md` §1 and §2.3,
`server/README.md`, and the "You disconnect" row in `EXPERIENCE.md`.

## Alternatives considered

1. **The relay resends everything, and the client skips turns it ran.** No relay change, and the closest rival.
   *Rejected because* the cost still grows with the match: Firefox needs about 75 ms per 1,000 one-turn messages
   (ADR-0034), so about 2.3 s at 30,000 turns. It is also unsafe alone: a client that diverged just before the drop sees
   the same stream as a healthy one, so it cannot know that it must rebuild.
2. **`resumeFrom` in `hello` and `firstTurn` in `resumeState`.** Cleaner to read, and old JSON parsers would ignore both.
   *Rejected because* `messages.ts` and the Go mirror are wire sources, so the check demands a `PROTOCOL_VERSION` bump.
   A bump refuses pages reloaded during a deployment, which then forget their match, and locks out every stored
   replay (`apps/client/src/replay/flr.ts:81`). `firstTurn` is also redundant: every turn carries its tick.
3. **The relay infers the start from the slot's last hash.** *Rejected because* a reload looks the same and has no sim.
   Any signal that tells them apart might as well carry the tick.
4. **Reuse an ignored `hello` field,** such as `playerId` or `clientBuild`. *Rejected because* it gives a documented
   field a second meaning to avoid a check.
5. **A new control message after `welcome`.** *Rejected because* it adds a round trip, and an old relay is already
   sending turn 0 by then.
6. **Require a matching hash before any kept sim continues,** even when the slot was never lost. *Rejected because* it
   takes control from a player who still has it, to check what the next checkpoint checks anyway.
7. **Keep today's behaviour.** *Rejected because* the cost grows with match length and falls hardest on slow devices.

## Consequences

**Positive**

- A drop costs about a round trip plus the missed turns, at any match length. Reconnecting at a flapping link converges.
- The relay sends hundreds of turns instead of tens of thousands, which matters most when many players drop at once.
- A returning client with a wrong sim is now resynced instead of waiting for control that never comes.

**Negative / costs**

- Two resume paths to test instead of one. The rebuild path stays, and is exercised less often in real use.
- A hidden fault in a sim survives a drop that used to repair it. Checkpoints must catch it, with the gap in §2.
- Two new marks per slot in the relay, `kept` and `mustRebuild`.
- One relay input is outside the versioned format, and only documentation and tests guard it.

## Verification

**Relay unit tests (Go, fake clock)**

- `F` of 1, N−1 and N gives `F .. N-1`, then live turns, each once. `F` of 0, N+1, 2^32, −1, `1e3`, empty, or repeated
  with different values gives everything from 0. A first join ignores `from`.
- A divergence judged while the client is away, and a resync frame lost to a second drop, both force 0 until hand-back.
- A `kept` slot with a wrong claim gets one resync, whether the checkpoint was judged before or after the claim. Nobody
  receives `desync`, and a 1v1 goes on. A second divergence locks the slot.
- A takeover and return inside the missed turns; resent hashes; a spectator with `F` above its delayed position.
- Turns released while the resume is being queued arrive once, with `-race`.

**Client unit tests**

- `F` after a drop during live play, during a rebuild (turns received, not `currentTurn`), and with turns still queued
  in the worker. `F` is never stored.
- First tick `F`, 0 and another value; a gap in live play; an unprompted `resumeState`; both flags stay set after
  `caughtUp`; a second stream failure stops.
- Worker: `resume{target}` with the sim before, on and past the checkpoint reports the right hash. A kept sim and a
  rebuild of the same log have equal hashes, with a takeover in the gap. No old events are posted above 100 turns.
- Orders given while disconnected are not sent later.

**Real-relay browser tests (three browsers).** Extend `resume.spec.ts`, whose dropped-socket case now expects a kept sim:
no turn below `F` is received, and all checkpoint hashes match the opponent's. Cover drops of about 2 s and 12 s, three
drops in a row, and a forced wrong hash that ends in one rebuild.

**Making history long quickly.** The tests must not wait 25 minutes. A test-only relay program, built from the real
`wsserver`, runs turns at 1–2 ms up to a given turn and then at 50 ms. This needs a small hook in the match loop, which
fixes its ticker today, and `cmd/relay` will not expose it. Node bots play the match, as in `rejoin-budget`, and the
browser takes over one slot. At those rates 30,000 turns take 30–60 s if the bot sims keep up, which has not been tried.

**Acceptance.** At 30,000 turns or more in a 3v3, close the page's socket and refuse new ones for 10 s, and also for 12 s
so that a takeover is certain. At least 8 samples per browser on the reference laptop, measured from the open
of the socket that succeeds until the sim shows the player in control:

- **no sample above 1.0 s**, and the median within 200 ms of the same test at 2,000 turns;
- the number of history turns received is exactly `N − F`.

Report the time from the end of the block to socket open separately: backoff and browser behaviour decide it. Under
ADR-0034's proxy B, record the result without a threshold.

`pnpm fl golden check` passes without an update, and `pnpm fl versions check --base origin/main` passes without a bump.

## What is verified, estimated and unknown

- **Verified by reading the code** at `8961151`: every row of the first table, plus the statements about tokens, bots,
  results and draining. Nothing was built, run or measured for this ADR.
- **Estimated:** a 10 s drop misses about 200–240 turns, or 20–40 ms of simulation at ADR-0034's browser rates
  (3.0–4.8 s for about 30,000 turns). Scaling proxy B's times the same way gives 0.3–1.2 s. Control then needs a judged checkpoint,
  about one more round trip, and a turn.
- **Unknown:** how long each browser takes to notice a dead network, and whether it delays new sockets after failures. The
  client has no timeout for a connection attempt that hangs. If the measurement shows that this dominates, add one.
  How often players drop, and for how long, is not measured either.

## Revisit when

- Acceptance fails, or `kept` slots are resynced in real matches. Any such case is a determinism bug to investigate.
- A `PROTOCOL_VERSION` bump happens for another reason. Decide then whether `from` belongs in `hello`.
- Reloads need to be as cheap as drops, or the relay stops keeping the log from tick 0.
