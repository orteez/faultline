# ADR-0036: Keep the running sim across a socket drop and send only the missed turns

- **Status:** Accepted
- **Date:** 2026-12-24
- **Deciders:** WS-NET, WS-SIM
- **Related:** Amends [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md) (decision sentence, §1, §3),
  [ADR-0014](0014-replays-snapshots-reconnect.md) §3 and [ADR-0013](0013-versioning-and-release.md) §2;
  [ADR-0010](0010-netcode-transport-relay.md) §4, [ADR-0028](0028-match-tickets-and-session-identity.md) §3,
  [ADR-0029](0029-checkpoints-snapshot-trust-desync-response.md) §8,
  [ADR-0030](0030-relay-match-lifecycle.md), [ADR-0032](0032-ai-execution-tiers.md).
  §4 and "Measured" are amended by [ADR-0039](0039-reconnect-on-a-new-path.md).
  Number 0035 is reserved for a shelved draft on batching history turns.

## Context

When a player's socket drops while the page stays open, the client replaces its running sim with tick 0 and runs the
whole match again. Late in a 25-minute match that takes 3–5 s on a laptop. Under ADR-0034's slowest CPU proxy, even a
12-minute match took 26–72 s. Yet the page still holds a correct sim that lacks only the turns sent while it was away.

This ADR covers connection recovery only. It gives the losing side nothing, and changes no game rule. A page reload
loses the sim and is out of scope.

### What the code did when this was decided (`8961151`)

Paths: `net/` is `apps/client/src/net/`, `relay/` and `wsserver/` are under `server/internal/`.

| Fact | Where |
| --- | --- |
| Every `resumeState` with null `data` calls `sim.rebuild` | `net/online-session.ts:194` |
| A resume queues `welcome`, `resumeState{currentTurn: N}`, then turns `0 .. N-1`. The writer sets `next = 0` | `wsserver/server.go:613`, `wsserver/delivery.go:184` |
| `TurnsFrom(dst, from, to)` already serves any starting turn, and the log keeps every turn | `relay/room.go:479` |
| `Rejoin`, queueing the history and registering the connection happen under one `dispatchMu`, so no live turn falls between | `wsserver/server.go:537–603` |
| A reload and a socket drop send the same `hello`. The relay cannot tell them apart | `net/relay-client.ts:571` |
| A `HASH` from an AI-held slot is not a vote but a claim to the slot. Only for a human-held slot is a repeated report ignored | `relay/checkpoint.go:41–49` |
| A claim that differs from the judged hash is refused, and nobody tells the client | `relay/checkpoint.go:43, 218, 258`, `wsserver/server.go:740` |
| A slot diverged while its client is away gets no resync, only `minCatchUp` and the AI | `relay/checkpoint.go:197` |
| `_highestTurnTick` jumps to `currentTurn - 1` before those turns arrive | `net/relay-client.ts:776` |
| Early turns are sorted, but nothing checks for gaps, then or later | `net/relay-client.ts:770` |
| The worker deletes a turn before it steps. If the step throws, that turn is gone and the sim can never go on, while the page still answers pings, so the AI does not step in | `packages/sim/src/worker.ts:750–757` |
| The relay ignores unknown query parameters. It already reads `match` and `players` | `wsserver/server.go:421` |

## Decision

**After a socket drop, the client will keep its sim and ask for turns from the first one it has not received, with an
optional query parameter on the relay URL. The relay answers from there, or from 0. The first turn that arrives tells
the client which. This is a protocol change that needs no version bump.**

### 1. Asking and answering

```
client:  GET /ws?match=ID&from=F        then the same hello{resume: true, resumeToken} as today
relay:   welcome, resumeState{currentTurn: N}, TURN(S), TURN(S+1), …      S is F or 0
```

- **`F` is the next tick the page expects**, counted as each turn is handed to the sim worker, in order. It is not
  `highestTurnTick`, which would claim turns that never arrived, and not the sim's tick, since the worker may still
  have turns queued. `F` lives in memory only: in `sessionStorage`, a reload or a duplicated tab would claim a sim it
  does not have. The client leaves it out when it is 0 or `neverKeep` is set (§3).
- **The relay uses `F` only if** the connection is a resume or a spectator, `F` is a plain decimal with
  `0 < F ≤ N`, and the slot is not marked `mustRebuild` (§2). `N` is the delayed position for a spectator. In every
  other case, including a malformed value or a client claiming to be ahead, `S = 0`. It never rejects for `from`.

**What the client does with a `resumeState` that follows a `welcome`:**

- **Rule A.** If it did not send `from`, it rebuilds at once, as today. It infers nothing.
- **Rule B.** If it sent `F`, it waits for the first turn and then looks at `neverKeep` again, because the worker may
  have failed meanwhile:

| First to arrive | Client does |
| --- | --- |
| Turn `F`, `neverKeep` clear | Keeps the sim. If nothing was missed, this is simply the next live turn |
| Turn `F`, `neverKeep` set | Reconnects at once without `from`: turns from `F` are no use to a rebuild |
| Turn 0 | Rebuilds from tick 0. The relay refused, or is older than this ADR |
| `matchEnd` | Keeps the sim. The relay sends `matchEnd` after all turns, so this means `F = N` and nothing was missed |
| Another turn | Failure (§3) |

- A `resumeState` **without** a `welcome` before it is a resync. It always rebuilds from 0, even while Rule B waits.
- A `resumeState` with `data` comes from a relay older than ADR-0034. The client answers `snapshotRejected`, as today, and
  ignores turns until the next `resumeState`. Otherwise a snapshot taken at tick `F` would look like an acceptance.
- After that every turn must have the expected tick, live turns included. The buffer-and-sort path goes: the relay
  sends `resumeState` before any turn, and TCP keeps the order.

**In the relay's delivery** the change is one field: `outItem` carries `from`, and the writer sets `next = from` instead
of 0. The hand-over to live turns does not change.

### 2. When the client's own state is trustworthy

A kept sim ran the relay's turns, in order, without a gap. That is exactly what justified trusting it a moment before
the drop, so a drop alone needs no new proof.

**One new mark per slot, `mustRebuild`,** settles the rest:

| Event | Effect |
| --- | --- |
| `divergeLocked`: the slot lost a vote | Sets the mark. Everything else as today, `diverged` and `locked` included |
| A wrong claim, mark clear: the AI holds the slot, and a `HASH` or `caughtUp` inside today's limits differs from the judged hash, now or once it is judged | Sets the mark and sends that client a resync from 0 |
| A wrong claim, mark set | Refused silently, as today |
| A resume, mark set | Turns start at 0 |
| Hand-back | Clears the mark. Nothing else does |

- **A wrong claim never touches `diverged` or `locked`,** and sends no `desync`. A claim is not a vote. In a 1v1, the
  only voter left is the rival, who may lie. A strike per wrong claim would let them lock the honest player's slot on
  the second one. A locked slot does not count in the result quorum (`relay/lifecycle.go:117`), so the rival's own result
  claim would then win the match. The resync sets `minCatchUp` and `rebuilding` and drops the stored claim, as
  `divergeLocked` does.
- The rule does not ask how the sim got there. It also covers a hidden or frozen tab that the AI replaced without a
  drop, and a rebuild after a reload, which gets one more try. Each hand-back allows at most one such resync.
- Queueing a resync must not clear the mark, since that frame can be lost with the socket.
- **Code this touches.** `claimLocked` and `settleLocked` must return events. `ReportHash` discards `claimLocked`'s
  result today (`:43`), and `Room.CaughtUp` is called without `dispatchMu` (`server.go:740`), so it must go
  through `m.apply`.

**Hashes from around the drop.** Those computed or in flight during it are lost, and a 1v1 checkpoint would then wait 200
ticks and be judged on one report. So a client that keeps its sim sends its stored hashes again for the last 200
ticks before `F`. For a human-held slot, the relay ignores those it already has. For an AI-held slot, they are claims like
any other, and correct ones may return control early.

**Accepted gap: nobody left to compare with.** If the AI holds every human slot, the first to return is believed
(`relay/checkpoint.go:267–274`). With a rebuild that was a fresh sim. A kept sim could have gone wrong shortly before the
drop, after its last judged checkpoint. Then:

- its hash becomes the judged one, and it alone votes from then on;
- every other player who returns with a **correct** sim is refused, resynced once, and refused again. The AI keeps
  their slots for the rest of the match, because AI-held slots do not vote and cannot correct the reference;
- if they are connected, they still count in the result quorum, so a 1v1 with two different results ends `unresolved`.
  If they never return, the wrong sim's result stands;
- the replay carries the wrong checkpoints and fails verification.

It takes an undetected divergence, and then every human away for more than 10 s. A lone human against bots is
unchecked for the whole match anyway. Rebuilding whenever no voter is left would cost most after a relay or network
outage, when everyone drops at once. We accept the gap and count it: `kept_unvoted_total` rises, with a log line, each
time a claim is believed without a voter from a client last served from `F > 0`. For that the slot remembers its last
starting turn. The number is for reporting only and decides nothing.

### 3. Failures, bounded

The page counts its failures in this match. The count never goes down, and `caughtUp` does not reset it.

- **A failure is** an unexpected tick (§1) or a **fatal worker error**: `worker.onerror`, or an `error` message between
  posting a rebuild and its `restored`. An exception in a step always reaches `worker.onerror`, because `pump` runs only
  from a timer, outside the `try` in `handle`. Other `error` messages, such as a failed replay export, are not fatal.
- **First failure:** `neverKeep` is set. The client closes the socket, reconnects at once without `from`, and
  rebuilds. It does not wait for the next drop, because the sim is already dead.
- **Second failure:** `gaveUp`. The client closes the socket and shows "The match could not be restored", with "Reload"
  and "Leave". The saved session stays, so a reload can still resume.
- **`gaveUp` must show in live play too.** `CatchUpScreen` hides itself and ignores `fail` when no catch-up is active
  (`apps/client/src/ui/catch-up-screen.ts:78, 107`). It gets a permanent failed state that does not depend on the
  tracker.
- **A resync is not a failure.** The relay orders it, and `mustRebuild` bounds it.
- **A drop is not a failure.** Retries go on until the relay answers, as today, and each starts where the last one
  stopped. A flapping link therefore converges. So does a rebuild after a reload that is interrupted, since its half-built
  sim is the page's own.
- **There is no limit on absence.** The log goes back to tick 0, so the missed turns always cost less than all turns.

### 4. Noticing a dead link and reconnecting

Today only a closed socket starts a reconnect. A dead network may not close it for a long time.

- **Silent socket.** From `welcome` until the match ends, 5 s without any frame means the link is dead. Any frame
  counts, not only turns: the relay pings each player every second, also in a room that has not started. Spectators get
  no pings, and no turns for up to 30 s, so after 2 s of silence the client sends its own `PING`, which the relay
  answers for them too. Online matches have no pause.
- **Only observed silence counts.** The check runs every second on the existing timer worker, which hidden tabs do not
  throttle (`net/timer.worker.ts`). If a check runs more than 1 s late, the page was frozen, asleep or busy, and frames
  may be waiting unread. The count then starts again, with a `PING`.
- **Hung attempt.** A reconnect with no `welcome` after 5 s is abandoned. The limit is 10 s for the second such attempt
  in a row and 15 s after that, the relay's own handshake limit, so a slow link still gets through. The client's own
  wait before `hello` does not count.
- **Abandoning a socket** detaches it and counts as closed at once, without waiting for `onclose`, which a dead network
  delays. The relay may still hold the old connection; a resume already replaces it.
- **Slow networks.** Frames keep coming during a long history, so a slow link is not silent. A burst of packet loss can
  exceed 5 s and cause a needless reconnect. That now costs a round trip, not a rebuild.
- **Retry times.** The first retry comes at a random moment between 0.2 and 1.2 s, so that players dropped together do
  not return together. Then 1 s, then every 2 s, each ±25%. After 30 s without success, every 4–5 s. The
  browser's `online` event triggers an attempt at once. The old steps (0.5, 1, 2, 4, 4 s) left a gap from 7.5 to 11.5 s, across the
  takeover at 10 s.

### 5. The sim and the player's input

- **While disconnected** the worker runs the turns it has, then stalls as lockstep requires. There is no local prediction.
  The last frame stays, and the camera, selection and terraform preview work, since they do not touch the sim.
- **One rule, `canCommand`,** decides whether the player can give orders. It is true when the client is
  connected, the sim is level, the AI does not hold the slot, and the match has not ended. Spectators never can. **Level**
  means that the sim has reached the `currentTurn` of the last `resumeState` and no catch-up is active. The first half is
  needed because a gap of up to 100 turns never activates the tracker.
- `canCommand` drives sending, order sounds, markers and the banner together. Today `submit` returns false when
  disconnected and the relay silently refuses an AI-held slot (`relay/room.go:608`), yet the player sees and hears a
  confirmation in both cases.
- **Orders given while it is false are dropped, not queued.** Sent seconds later, they would act on a battle that has
  moved on. An order sent just before the drop either reached the log, and comes back in its turn, or is lost, also when
  the link is dead but not yet noticed. None is sent twice.
- **AI takeover** is a `playerControl` command in the log. It applies on its tick like any other, in the kept sim too,
  and the sim computes the AI's actions itself. Hand-back arrives in the next turn the same way.
- **The sim worker does not change.** `HASH` reports already claim an AI-held slot, so the kept path needs no `caughtUp`
  and no catch-up target. Above 100 waiting turns the worker enters catch-up mode by itself (`worker.ts:719`), as
  for a tab that fell behind. If a very long gap arrives slower than the sim runs, the mode may end early and start
  again. That could let a few old sounds through, and restarts the progress bar. It does not affect the state.
- **Input delay.** `welcome.inputDelayTicks` never reached the sim after a resume. That is fixed separately.
- **Bots** hosted by this client stop at the drop and start only on a new `botHost`, as today. None runs with 5 or more
  turns waiting.

### 6. Other situations

| Situation | Behaviour |
| --- | --- |
| Match ends during the drop | Unchanged: `match_ended`, and the client says so. The final turns are not served, so the kept sim does not reach the end |
| Match decided before the drop | The client sends its stored `matchResult` again after `welcome`, as today. `rebuilding` still holds the deadline, for at most 30 s |
| Relay draining | Running rooms accept resumes, `from` included |
| Relay restarted | Rooms are in memory, so `match_not_found`. The kept sim cannot continue |
| Tab hidden | The worker keeps running, and reconnect timers use the timer worker too. A frozen page returns late, which the missing absence limit makes safe |
| Spectator | Same `from`, checked against the delayed position. Spectators report no hashes, so a wrong view is no more detectable than today |
| Several quick drops | Each resume gets a new `F` and token. The old token stays valid until the client speaks (ADR-0028), so a lost `welcome` is harmless |
| Two tabs on one slot | Unchanged: the newer connection replaces the older, whose token then fails. Each tab's `F` describes its own sim |
| Socket stalls, then recovers within 5 s | Not a resume: the turns arrive on the same socket. The relay's write timeout (5 s plus the frame's size, `delivery.go:155, 218–227`) may close it first, once its send buffer is full. That is a normal drop |
| First connection drops before `welcome` | There is no sim to keep. The first join is retried, and the ticket may claim its slot again: [ADR-0037](0037-retry-a-first-connection-until-the-client-speaks.md) |

### 7. What the player sees

1. **Disconnected:** the frozen world with "Reconnecting… Your orders are not being sent". The full-screen cover appears
   only if a catch-up was already running.
2. **At most 100 turns missed (5 s):** the sim runs them in normal mode, and the banner goes when `canCommand` is true.
3. **More than 100:** catch-up mode, which mutes old sounds and effects. The progress screen keeps its rule of showing
   only after 300 ms, so a 10 s drop on a laptop should not show it.
4. **Connected, but the AI holds the slot:** "The AI is commanding your army. Returning control…". The same banner shows
   for a takeover without a drop. A locked slot keeps the badge only, but the client cannot tell the two apart, so after
   10 s the text becomes "The AI is commanding your army".
5. **"You're back in control"** shows once, when `canCommand` becomes true again after the AI held the slot. After a
   shorter drop the banner just goes.

### 8. Security

- `from` selects a suffix of the turns this connection would get anyway. Spectators stay behind their delay. A wrong
  `F` can only harm the client that sent it, and its hashes are still judged.
- Slot and identity come from the resume token alone. `from` is not a secret, so it may appear in access logs.
- **Dropping on purpose gains nothing.** Turns keep coming, the army stands idle for 10 s and then only defends.
  Returning faster shortens that penalty, but is never better than staying connected.
- **A lone lying opponent** can already keep a returning player from control. A false hash now also costs that player one
  rebuild per return. It earns them no strike, cannot lock their slot, does not remove them from the result quorum, and
  shows them no false state.

### 9. Versions and deployment

This **is** a protocol change, and `WIRE.md` will document it. It needs no bump of `PROTOCOL_VERSION`, because a bump
exists to separate peers that would misread each other, and here no pair can:

| Client | Relay | Result |
| --- | --- | --- |
| New | New | Missed turns only |
| New | Older | The parameter is ignored, turns start at 0, the client rebuilds |
| New | Version 4 from before ADR-0034 | The same, once it has given up offering snapshots (§1) |
| Older | New | No parameter, turns start at 0 |

ADR-0013 §2 gets one narrow exception, which covers nothing else: **an optional relay URL parameter needs no bump if
either side may leave it out or ignore it, and every mix of old and new peers still works.** JSON fields, message types
and binary layout still need one. `fl versions check` does not look at the URL, so reviewers apply this rule.
`SIM_VERSION` and `CONTENT_VERSION` do not change either. Relay and client can be deployed in either order.

Stored replays and the shelved batching draft (0035) do not depend on this. Its rule that each turn must have the
expected tick is adopted here, and needs no wire change.

**A stored snapshot later.** A client could one day save its own state and, after a reload, ask for turns from that
tick. The relay side would be the same. Whether storage that a user can edit counts as "own state" is left open.

## Alternatives considered

1. **`PROTOCOL_VERSION` 5: `hello.resumeFrom`, answered in `resumeState.tick`, and the dead snapshot messages removed.**
   The reviewer's preferred form: typed, explicit, and no inference from the first turn. *Not taken now because* a bump
   refuses pages reloaded during a deployment, which then forget their match, and locks out every stored replay
   (`apps/client/src/replay/flr.ts:81`), for a gain in form only. **Take it when a bump is needed for another reason**,
   and drop the URL parameter then.
2. **The relay resends everything, and the client skips turns it ran.** No relay change. *Rejected because* the cost
   still grows with the match: Firefox needs about 75 ms per 1,000 one-turn messages (ADR-0034), so about 2.3 s at 30,000
   turns. It is also unsafe alone: a client that diverged just before the drop sees the same stream as a healthy one, so
   it cannot know that it must rebuild.
3. **The relay infers the start from the slot's last hash.** *Rejected because* a reload looks the same and has no sim.
   Any signal that tells them apart might as well carry the tick.
4. **Reuse an ignored `hello` field,** such as `playerId` or `clientBuild`. *Rejected because* it gives a documented
   field a second meaning to avoid a check.
5. **A new control message after `welcome`.** *Rejected because* it adds a round trip, and an old relay is already
   sending turn 0 by then.
6. **Require a matching hash before any kept sim continues,** even when the slot was never lost. *Rejected because* it
   takes control from a player who still has it, to check what the next checkpoint checks anyway.
7. **Treat a wrong claim as a divergence** (this ADR's first draft). *Rejected because* a lying rival could win with it
   (§2).
8. **Keep today's behaviour.** *Rejected because* the cost grows with match length and falls hardest on slow devices.

## Review

An independent review accepted the first draft with changes. Its main reasons:

- The URL parameter is acceptable because no pair of peers can misread it, but it must be called a protocol change.
- Strikes for wrong claims let a lone lying rival win a 1v1 (§2).
- A dead worker was only repaired at the next drop, which might never come, and giving up was invisible in live play (§3).
- Without detecting a dead link, a real network failure would not benefit (§4).
- Connected but AI-held, a player's orders vanished with a confirmation sound (§5).
- Two relay marks and a new worker message were more than needed (§2, §5).
- The first acceptance test did not define control, and all its drops crossed the takeover limit (Verification).

## Consequences

**Positive**

- A noticed drop costs about a round trip plus the missed turns, at any match length. A flapping link converges.
- The relay sends hundreds of turns instead of tens of thousands, which matters most when many players drop at once.
- A returning client with a wrong sim is resynced instead of waiting for control that never comes.
- A crashed sim worker recovers by itself once. Dead links are noticed in about 5 s.

**Negative / costs**

- Two resume paths to test instead of one. The rebuild path is exercised less often in real use.
- A hidden fault in a sim survives a drop that used to repair it. Checkpoints must catch it, with the gap in §2.
- The client infers the relay's answer from the first turn, and one relay input sits outside the versioned format.
- Some loss bursts cause a reconnect that patience would have avoided.

## Verification

**Relay unit tests (Go, fake clock)**

- `F` of 1, N−1 and N gives `F .. N-1`, then live turns, each once. `F` of 0, N+1, 2^32, −1, `1e3`, empty, or repeated
  in the URL gives everything from 0. A first join ignores `from`. A spectator with `F` above its position gets 0.
- `mustRebuild`: every row of the table in §2, for `HASH` and `caughtUp`, with the checkpoint judged before and after
  the claim. A resync frame lost to a second drop still forces 0.
- **Lying rival, 1v1:** the player drops, returns and is falsely contradicted, several times over. `diverged` and
  `locked` stay false, nobody receives `desync`, and the rival's false result does not win.
- All slots AI-held: the kept claim is believed, and the counter rises. It does not rise after a start from 0.
- Turns released while the resume is being queued arrive once, with `-race`.

**Client unit tests**

- `F` after a drop during live play, during a rebuild (turns received, not `currentTurn`), and with turns still queued
  in the worker. `F` is never stored.
- Rules A and B, each row; a worker error between asking and deciding; `resumeState` with `data`, then turns from `F`.
- Fatal and non-fatal worker errors. One failure rebuilds at once, a second gives up, and the screen shows in live
  play. `caughtUp` resets nothing.
- Silence of 5 s in a running room, an unstarted room and as a spectator; a late check restarts the count; hung attempts
  are dropped after 5, 10 and 15 s; retry times.
- `canCommand` for each of its conditions: no send, sound or marker while false, and "back in control" shows once.
- A kept sim and a rebuild of the same log have equal hashes, with a takeover in the gap.

**Real-relay browser tests (CI, three browsers)** assert exact facts, not times. `resume.spec.ts`, after drops of about
3 s and 12 s, and three in a row: exactly `N − F` history turns arrive, no rebuild is posted, all checkpoint
hashes equal the opponent's, and a new order runs. A forced wrong hash gives exactly one rebuild. A killed step gives one
rebuild and then control.

**Acceptance (opt-in, not CI).** One real-time 3v3 past 30,000 turns, as in `measure:rejoin`, supplies many drops. Close
the page's socket and refuse new ones for 3, 10 and 12 s. Only the 3 s drop is sure to stay clear of the AI takeover.
Take at least 8 samples per browser and length on the reference laptop. Measure from the open of the socket that succeeds
until **control: the sim is level, and an order sent after that open has run.** **No sample may exceed 1.0 s.** Report the
time from the end of the block to the socket open separately, and ADR-0034's proxy B without a threshold.

`pnpm fl golden check` passes without an update, and `pnpm fl versions check --base origin/main` passes without a bump.

## Build plan

In this order. Each step can land alone, and online play works after each.

| # | Step | Main files | Tests |
| --- | --- | --- | --- |
| 1 | **Relay: `mustRebuild`** and the resync on a wrong claim. Helps today's clients at once | `relay/checkpoint.go`, `relay/room.go`, `wsserver/server.go` (`CaughtUp` through `apply`) | `relay/recovery_test.go`, `relay/security_test.go` |
| 2 | **Relay: `from`** and the counter. Needs step 1. No client sends it yet | `wsserver/server.go`, `wsserver/delivery.go`, `relay/room.go`, `cmd/relay/main.go`, `server/README.md`, `WIRE.md` §1 and §2.3 | `wsserver/delivery_test.go`, `reconnect_test.go` |
| 3 | **Client: `canCommand`** and its banner texts | `game.ts`, `input/controller.ts`, `ui/multiplayer-panel.ts` | Their unit tests |
| 4 | **Client: expected-tick check, failure count, fatal worker errors, visible `gaveUp`.** The recovery is a full rebuild | `net/relay-client.ts`, `net/online-session.ts`, `sim-client.ts`, `ui/catch-up-screen.ts`, `main.ts` | `relay-client`, `online-session`, `sim-client`, `catch-up-screen` tests |
| 5 | **Client: keep the sim.** Send `from`, Rules A and B, resend hashes. Needs 2, 3 and 4 | `net/relay-client.ts`, `net/online-session.ts` | The same, plus `real-relay/resume.spec.ts`, whose dropped-socket case expects a rebuild today |
| 6 | **Client: dead links and retry times.** After 5, or each false alarm costs a full rebuild | `net/relay-client.ts`, `net/queue.ts` (share `workerTimer`), `main.ts` | `relay-client.test.ts` with a fake clock |
| 7 | **Measure**, record the result here, and update the "You disconnect" row in `EXPERIENCE.md` | `tests/determinism-e2e/rejoin-budget/` | Opt-in |

Steps 1 and 3 are independent and can be built in parallel. Client files are under `apps/client/src/`.

## What is verified, estimated and unknown

- **Verified by reading the code** at `8961151`: the first table and every statement with a file reference. Nothing was
  built, run or measured for this ADR.
- **Estimated:** a 10 s drop misses about 200–240 turns, or 20–40 ms of simulation at ADR-0034's browser rates
  (3.0–4.8 s for about 30,000 turns). Scaling proxy B's times the same way gives 0.3–1.2 s. After a takeover,
  control also needs a judged checkpoint, the hand-back turn, up to 4 ticks until the page sees it, and the order's own input delay:
  about 0.5 s in all on localhost. The 1.0 s limit leaves room for that, but not much for a slow link.
- **Chosen, not measured:** the limits of 5, 10 and 15 s and the retry times.
- **Unknown:** whether a browser delays new sockets after failures (Firefox does, see below), how often loss bursts exceed 5 s, and how often and
  for how long players drop.

## Measured (2026-12-25)

The acceptance run above, on the reference laptop (Ryzen 5 PRO 6650U), from about 30,000 turns on, 8 samples per row.
Every sample kept its sim: no rebuilds, and all checkpoint hashes matched. The figures are median / worst in ms.

*Amended 2026-12-25: the tool of the first two runs made sockets fail in a way that itself caused long waits in Firefox
([ADR-0039](0039-reconnect-on-a-new-path.md)). The "newest run" is the fourth (`eb77e29`), with the proxy tool and the
reconnect rule of ADR-0039 as amended. It also includes the 3D models and combat effects, which earlier runs did not all
have.*

| Browser | Drop | Open → control, first run (`68ce313`) | Open → control, newest run | End of block → open, newest run |
| --- | --- | --- | --- | --- |
| Chromium | 3 s | 200 / 219 | 212 / 240 | 840 / 1788 |
| Chromium | 10 s | 1281 / **2079** | 300 / 403 | 1785 / 2079 |
| Chromium | 12 s | 301 / 398 | 266 / 399 | 791 / 1397 |
| Firefox | 3 s | 239 / **2565** | 253 / 272 | 639 / 1729 |
| Firefox | 10 s | 417 / **1940** | 275 / 428 | 846 / 1780 |
| Firefox | 12 s | 382 / 474 | 384 / 453 | 1432 / 2096 |
| Firefox | 30 s | – | 489 / 554 | 1533 / 1997 |
| WebKit | 3 s | 295 / 447 | 437 / 665 | 1298 / 1889 |
| WebKit | 10 s | 1212 / **2340** | 811 / **1088** | 1309 / 2119 |
| WebKit | 12 s | 487 / **1066** | 821 / **1085** | 1397 / 1894 |

- **The first run failed:** 12 of 72 samples were over 1.0 s. At a takeover the newest checkpoint still waited for the
  silent slot's own report, and the relay did not count it again without that slot. A player back just after the takeover
  waited for the next checkpoint, up to 2.5 s.
- **The relay now counts open checkpoints again after a takeover for silence** (PR #54). **The second run passed:** 72 of
  72, the worst 671 ms.
- **The third run (`1f492f6`) failed:** Firefox was over the limits for the wait, and one WebKit sample needed 1085 ms from
  open to control. ADR-0039 has its figures and the fix for Firefox.
- **The fourth run failed on three WebKit samples only:** 1088, 1085 and 1028 ms from open to control. The limit stays.
  The likely cause is the test browser's slow drawing, see [FL-041](../plan/BACKLOG-v0.1.md#follow-ups). Every wait for the
  socket was inside its limit, in all three browsers, and no 3 s drop ended in a takeover.
- **Firefox does delay new sockets after failures.** How much, and what the client does about it, is in ADR-0039. The
  player sees "Reconnecting…" for all of it.
- **Under ADR-0034's proxy B** (no limit, 3 samples per row, fourth run) the worst control times were 1.3 s in Chromium,
  4.1 s in Firefox (after 30 s; 2.9 s after shorter drops) and 13.9 s in WebKit.

## Revisit when

- Acceptance fails, or wrong claims from kept sims appear in real matches. Unless a rival lied, each is a determinism bug.
- `kept_unvoted_total` is more than rare outside matches against bots. Then rebuild when no voter is left.
- A `PROTOCOL_VERSION` bump happens for another reason: take alternative 1.
- Reloads need to be as cheap as drops, or the relay stops keeping the log from tick 0.
