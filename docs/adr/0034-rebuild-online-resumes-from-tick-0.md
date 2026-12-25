# ADR-0034: Rebuild online resumes from tick 0 instead of trusting a peer's snapshot

- **Status:** Accepted
- **Date:** 2026-12-23
- **Deciders:** WS-NET, WS-SIM
- **Related:** Amends [ADR-0029](0029-checkpoints-snapshot-trust-desync-response.md) §3–§6 and §8, and
  [ADR-0014](0014-replays-snapshots-reconnect.md) §2, §3 and §5 (exact text below);
  [ADR-0010](0010-netcode-transport-relay.md) §5, [ADR-0013](0013-versioning-and-release.md),
  [ADR-0017](0017-anti-cheat-ranked-integrity.md), [ADR-0026](0026-authoritative-match-descriptor.md),
  [ADR-0030](0030-relay-match-lifecycle.md)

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

**What a snapshot saves.** Rebuilding means running the full command log from tick 0. The sim itself is fast, but the
shipped worker is not: `SimHost.pump` runs 8 ticks per timer wake, and browsers clamp nested timers to about 4 ms. An
independent review measured both, with live turns still arriving ("worker" is the real `SimClient` and sim worker), in
Chromium on a laptop:

| Rebuild | Bare step loop | Worker today | Worker, 200 ticks per wake |
| --- | --- | --- | --- |
| 1v1, 15 min | 0.44 s | **12.4 s** (Firefox 12.6, WebKit 12.5) | 1.0 s |
| 3v3 bots, 25 min | 1.8 s | 23.0 s | not run |
| 3v3 at the population cap, 25 min | 6.7 s | 29.1 s | 7.9 s |
| 3v3 bots, 60 min | 2.8 s | 58 s | 5.7 s |

- **Today's worker misses the targets** (ADR-0014: under 5 s; ROADMAP: 10 s for a 12-minute match, which takes 10.0 s
  before any network time). This decision therefore depends on the catch-up mode in item 6.
- **Slow devices.** The bare loop on a main thread throttled 6× took 9.3 s for 25 minutes of 3v3 bots and 40.2 s at the
  population cap. Chromium's page throttle does not slow workers, and no real low-end device was measured.
- **Army size.** The population caps allow about 120 units in 2v2 and 150 in 3v3. The cap load was synthetic and is
  pessimistic; the highest entity count seen was 197.
- **Size.** All turns of the 15-minute 1v1 are 198 KB on the wire. One snapshot is 287 KB raw and 382 KB as base64.

## Decision

**A client will never load simulation state that came from another client. Every online resume, resync and spectate
rebuilds tick 0 from the match descriptor and runs the relay's turn log.**

*Amended 2026-12-24 by [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md).* After a socket drop without a
reload, a client may keep its own running sim and get only the turns it missed.

1. **Relay.** It stops sending `snapshotRequest`, refuses `snapshotUpload` and keeps no snapshots. `resumeState` always
   has `data: null`, `tick: 0` and `hash: 0`, followed by every turn from 0. That path exists today for matches with no
   snapshot yet. Spectators get turns up to their delayed position.
   *Amended 2026-12-24 by ADR-0036.* The turns start at the client's `from`, if it sends a valid one and its slot need
   not rebuild.
2. **Client.** Online code never passes received bytes to `deserializeSimState`. If `data` is not null, it answers
   `snapshotRejected`. An older relay then falls back to older snapshots and finally to tick 0.
3. **Hand-back is unchanged.** `caughtUp` must still match a judged checkpoint, so a wrong rebuild never gets control.
   *Amended 2026-12-24 by ADR-0036.* The first wrong claim since the last hand-back also triggers a resync from tick 0.
4. **`FLS1` stays for local use:** replay seeking, and the state attached to desync reports. A client loads only
   snapshots it made itself. `stateHash()` stays a desync detector and is not described as tamper protection.
5. **New fields** need no trust decision, because no peer data is loaded. Two tests guard this (see Verification).
6. **Catch-up mode.** While more than 100 turns behind, the worker runs ticks in time slices of about 50 ms, not 8 ticks,
   and yields without a nested timer. It publishes at most one progress frame per slice. It posts no sim events,
   automatic snapshots or bot commands, so old sounds and telemetry do not fire again. It still posts hashes, `caughtUp`
   and the match result.
7. **Delivery.** Live turns never queue behind a catch-up. The relay's writer reads the turn log by position until it is
   level, with one turn per WebSocket message as today. A slow client falls behind; it is not disconnected for queue
   overflow. Today the queue holds about 12.8 s of live turns, so a slow link can be dropped and start again from 0. Each
   slot's 8 MiB log budget is cut to a size that honest play cannot reach. The value is measured when this is built.
8. **Match result.** A connected client that is still rebuilding counts toward the result quorum, so a 1v1 win claimed
   meanwhile ends as `unresolved` after 10 s today. The relay holds that deadline open while such a client rebuilds, up
   to 30 s in total.

Two rules were added while building items 7 and 8. A result claim older than the last judged checkpoint is accepted
when it matches a claim that still stands, because the winner's later checkpoints are judged while the other player
rebuilds. The relay also ignores round-trip samples from a rebuilding client, so that its backlog does not raise
everyone's input delay. Separately, the replay size limit already held slots to 7.5 MiB (1v1), 3.75 MiB (2v2) and
2.5 MiB (3v3); the budget is now 4 MiB, which mainly changes 1v1.

**Order of work.** Item 6 first, then items 7 and 8, then items 1 and 2, which remove snapshots. Each step is useful
alone, and online play never depends on a slow rebuild. Until the last step ships, the hole stays open.

**A client may keep its own state.** After a socket drop without a page reload, a client could continue from its live
sim and skip turns it already ran. That trusts no peer and needs no protocol change. It is allowed, but not required.

**Text amended when this is accepted.** ADR-0029: §3 (capture on request), §4 (trust), the snapshot half of §5, the
non-null `data` case in §6, "from the last verified snapshot before `T`" in §8, the reason given for rejecting
alternative 2, and the consequence "A malicious snapshot can waste a retry but cannot corrupt a match". ADR-0014: the
upload in §2, steps 2–3 of §3, the snapshot in the §5 join flow, and "hash-verified snapshot is neutral" under
Alternatives. ADR-0010: "resync from a majority snapshot" in §5. `WIRE.md` §2.3, `server/README.md` and the snapshot
wording in `EXPERIENCE.md` change with the code. ADR-0029 §1, §2, §7 and the desync outcomes stay.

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
   `PROTOCOL_VERSION` bump, a Go mirror and a voting rule, and a colluding majority could still plant state. In exchange,
   rejoin time stays nearly constant, which is the strongest argument against this ADR. **It is the fallback** if
   rebuilds are too slow in practice. In a 1v1, the returning player's own earlier digest could be the second vote.
4. **(d) Leave immutable fields out of the snapshot.** *Rejected because* the mutable gaps, forgery and self-vouching
   remain.
5. **All clients upload, and the relay compares bytes.** Needs no new message. *Rejected because* each client would send
   about 0.4–0.5 MB of base64 at once, on the same socket as its commands.
6. **Load a peer's snapshot and verify it in the background.** *Rejected because* it still needs the full rebuild, and
   shows possibly false state first.
7. **(a) + (b) with a cryptographic state hash.** *Rejected because* it changes the sim, the wire and every golden, and
   one client can still vouch for itself.

## Consequences

**Positive**

- All three holes close, including against a colluding majority: there is no peer state to plant.
- Less code, less relay memory and no upload bursts. The Dozer bug can no longer break an online resume.

**Negative / costs**

- **Rejoin time grows with match length and army size**, and it falls hardest on slow devices in long team games. At the
  population cap on a CPU six times slower, a 25-minute 3v3 takes about 40 s. We accept this for now.
- After a quick refresh the client still answers pings, so the AI does not step in. The player's army stands idle until
  the rebuild ends, and so do any bots that client hosts.
- `caughtUp` is refused when a rebuild takes longer than about 100 ticks. In review, control still came back 43–50 ticks
  later through ordinary `HASH` reports. A fast rebuild also exceeds the relay's `HASH` burst limit, so some old hashes
  are dropped; live ones recover within seconds.
- The relay allocates about 2.2 MB for each resume at 15 minutes. Many players reconnecting at once causes a spike.
- A client whose engine has a determinism bug will usually hit it again when it rebuilds, and then lose its slot to the
  AI. A snapshot from after the fault could have hidden the bug.

**What an attacker can still do**

- A lone 1v1 opponent, or a colluding majority, can report false hashes. The honest player is then refused control or
  replaced by the AI. They cannot be shown a false state.
- A player can fill their log budget or spam orders to make a rival's rebuild slower. In review, constant orders made
  each tick about 4.7 times dearer in a 1v1. Item 7 limits the size, not the cost of each order.
- The relay is still trusted for the descriptor, turn order and turn contents.
- Map hacks remain possible (ADR-0017).

## Verification

- Relay unit test: over 5,000 ticks no `SnapshotRequestEvent` is emitted, an upload is refused, and `Rejoin`, resync and
  `SpectatorCatchUp` all return no snapshot and every turn from 0. Include the case with one remaining voter.
- Client test: `resumeState` with non-null `data`, including an unaltered valid snapshot, is refused and never reaches
  `deserializeSimState`.
- Real-relay E2E: resume at ticks 200, 2,000 and 24,500, and a spectator joining at minute 21. Each reaches equal hashes,
  and each player regains control.
- Rejoin budget, measured through the real worker from socket open to control returned: ≤ 5 s on the reference laptop for
  a 25-minute 3v3 with typical armies, and ≤ 10 s for a 12-minute match on the low tier. Measure the low tier on a
  CPU-limited process or a real device, never with Chromium's page throttle.
- Catch-up mode: a rebuild reaches the same hashes as live play, posts no sim events, and keeps answering messages
  between slices.
- Relay delivery: a resume over a slow link (256 kbit/s) and one against a full log both finish without a disconnect.
- Relay result: a win claimed while the other player rebuilds is agreed, and the 30 s limit still ends the match.
- `resume.spec.ts` part 3, `snapshot.spec.ts` and the Go snapshot tests assert today's behaviour and must change.
- Snapshot guard for local use: for every golden replay, restore at several ticks, run 300 more, and require
  **byte-identical** snapshots as well as equal hashes. This catches a field that is saved but not restored, or unhashed
  and divergent. Add ticks with a pending Dozer edit together with that bug's fix; they fail today.
- `pnpm fl golden check` and `pnpm fl versions check --base origin/main` pass with no bump.

## Measured rejoin times (2026-12-24)

**Result: the 25-minute budget is met in Chromium and missed in Firefox and WebKit.** The 12-minute low-tier budget is
still unverified, because no low-tier device was available; the CPU-limited proxies below miss it in some cases. The
decision above is unchanged.

**Method.** `pnpm --filter @faultline/determinism-e2e measure:rejoin`
([instructions](../../tests/determinism-e2e/rejoin-budget/README.md)) on the code of commit `bd0447c`. Real api and
relay on localhost, a production client build, and a headless browser at 1920×1080 with the default renderer. A 3v3 on
`overgrown-city` (disasters and fog off) was played live by the arena's `easy` bots, changed to stay at home and ignore
control points, because matches between unchanged bots mostly end well before 25 minutes. The browser resumed one slot
after the AI had taken it over. Times run from socket open until the sim shows the player in control again. Every
rebuilt state matched the bots' checkpoint hashes. Machine: Ryzen 5 PRO 6650U (12 logical CPUs, 30 GiB, Linux),
otherwise near idle (1-minute load 0.2–4.8 during samples, the measurement included). The relay and the bots ran on the
same machine.

**25 minutes, not CPU-limited** (30,300–32,500 turns, 74–81 units, 117–126 entities, 8 samples each, budget 5 s):

| Browser | Median (range) | Client start before the rebuild | Rebuild | Against 5 s | Without drawing (3 samples) |
| --- | --- | --- | --- | --- | --- |
| Chromium | 3.8 s (3.7–4.0) | 0.7 s | 3.0 s | Met, 24% spare | 3.5 s |
| Firefox | 7.2 s (6.8–7.4) | 2.4 s | 4.6 s | **Missed** | 6.5 s |
| WebKit | 5.4 s (5.1–5.9) | 0.4 s | 4.8 s | **Missed** | 3.5 s |

**12 minutes** (14,700–18,600 turns, 71–73 units, 102–108 entities, 3 samples each, budget 10 s on the low tier).
The proxies cap the whole browser process tree with a cgroup CPU quota; the GPU is not limited.

| CPU | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| Not limited (not low tier) | 1.9 s (1.8–2.0) | 3.3 s (3.3–3.3) | 2.5 s (2.4–2.8) |
| Proxy A: two cores, 66% quota | 7.9 s (7.1–8.6) | **13.4 s** (12.6–13.9) | 9.3 s (8.8–**10.6**) |
| Proxy B: one logical CPU, 33% quota | **34 s** (33–36) | **68 s** (59–72) | **31 s** (26–33) |

A single-threaded loop ran 1.6–2.9 times slower under proxy A and 3.4–11 times slower under proxy B. A lets one thread
run faster than a low-end core would, and B makes every thread of the browser share a third of one, so a real device
should fall between them. That is an assumption, not a measurement.

**Where the time goes.**

- **Turn delivery** is not a network limit here, but the rebuild does not start before the turns are in: in Chromium and
  Firefox the client posted the rebuild only when, or just after, the last of the one-turn messages had reached the main
  thread (0.7 s and 2.1 s of a 25-minute match). In Firefox this is a third of the whole time.
- **Sim.** The bare step loop in Node took 2.2–2.4 s for 30,000 turns and 0.9–1.0 s for 14,400. The browser workers
  needed 3.0 s (Chromium), 4.6 s (Firefox) and 4.8 s (WebKit), which includes receiving the turns and the checkpoint
  hashes.
- **Drawing** during the rebuild cost about 1.9 s in WebKit, 0.7 s in Firefox and 0.3 s in Chromium, comparing medians
  of separate runs.
- **Under proxy A** (12 minutes), client start plus rebuild was 2.1 + 5.7 s in Chromium, 4.1 + 9.1 s in Firefox and
  1.1 + 7.2 s in WebKit (medians). Turn delivery took all but 0.1–0.2 s of the start in Chromium and WebKit; Firefox had
  0.9 s of other start-up after it.
- Page load before the socket opens (0.05–0.3 s here, on localhost) is not part of the budget.

**Limits.** Headless Playwright builds on Linux, not shipped Firefox or Safari. This laptop is newer than the 2020 iGPU
reference of ADR-0015, so reference hardware should be slower. No latency or bandwidth limit on the link. The bots fight
and give orders less than players would, and the armies are below the population cap (about 150 units), so heavier
matches will take longer. There is still no rejoin-time metric from real clients.

**Options**, none of them tried except as noted:

1. Draw nothing until caught up. The run without drawing suggests this alone brings WebKit within 5 s, not Firefox.
2. Start the map load and sim worker without waiting behind the burst of turns, or take the turns off the main thread.
   Client only. This targets Firefox's 2.4 s start.
3. Send and post turns in batches instead of one message each. A wire change needs a `PROTOCOL_VERSION` bump.
4. Keep the client's own sim across a socket drop (already allowed above). It helps drops, not reloads.
5. Alternative (c), an agreed snapshot digest, which keeps rejoin time nearly constant.
6. Change the budgets or the supported browsers for long team games.

## Measured again after the client changes (2026-12-24)

**Result: the 25-minute budget is not yet confirmed in Firefox.** The samples below are longer matches than the budget
case, because the measurement waited for the machine while the live match played on. Even so, Chromium and WebKit were
within 5 s at up to about 40,000 turns, and Chromium mostly at 44,000. The 12-minute low-tier case was not measured again. The baseline above stays the only measurement at the budget's
match lengths.

**What changed, client only.** The world is not drawn while the sim catches up; a progress screen covers it. The client
loads the map and starts the sim worker before it sends `hello`, so no load waits behind the burst of turns, and it posts
history turns to the worker 256 at a time. It remembers the match's map for a reload. No wire, relay, sim-rule or content
change; state hashes are unchanged.

**What had blocked the start.** The history is one message a turn, and every later step that needed a browser task (a
script chunk, the map fetch) waited behind all of them. So the rebuild was posted only once the turns were in. It is now
posted 16–135 ms after the socket opens on a full CPU, while turns are still arriving.

**Method.** As above, on commit `50e6467`, in two runs. The page URL now holds `map=`, as a launched match's URL does.
Samples taken while another project's tests ran on the machine are left out (5 of 78). Both runs overran their target
lengths, so their turn counts are given. Full CPU, both runs together:

| Browser | Samples | Turns | Socket open → control | Turns delivered |
| --- | --- | --- | --- | --- |
| Chromium | 4 | 38,000–39,000 | 3.8 s median (3.0–3.9; one sample was at 30,255 turns) | 1.1 s |
| Chromium | 5 | 41,000–45,000 | 4.5 s (4.2–5.3) | 1.2 s |
| Chromium | 8 | 49,000–51,000 | 5.3 s (5.1–5.5) | 1.4 s |
| Firefox | 3 | 38,000–39,000 | 6.0 s (5.8–6.0) | 2.9 s |
| Firefox | 3 | 44,000–45,000 | 7.1 s (6.9–7.1) | 3.3 s |
| Firefox | 14 | 48,000–52,000 | 8.0 s (7.6–8.3) | 3.8 s |
| WebKit | 3 | 38,000–40,000 | 4.3 s (4.1–4.5) | 1.1 s |
| WebKit | 3 | 44,000–45,000 | 5.0 s (4.9–5.1) | 1.1 s |
| WebKit | 14 | 49,000–62,000 | 6.0 s (5.5–6.9) | 1.2–1.3 s |

These matches also had somewhat larger armies than the baseline (74–93 units against 74–81). The world was on screen
0.02–0.34 s after control.

**Estimate for 30,000 turns, not a measurement.** A least-squares line of time against turns through each browser's
samples above, read at 30,000. The last column instead scales every sample in proportion to its turns, which ignores fixed
start-up cost.

| Browser | n | Linear fit at 30,000 | Residual standard deviation (largest) | Proportional scaling, median (range) |
| --- | --- | --- | --- | --- |
| Chromium | 17 | 3.0 s | 0.26 s (0.9 s) | 3.1 s (3.0–3.8) |
| Firefox | 20 | 4.4 s | 0.07 s (0.24 s) | 4.8 s (4.6–4.9) |
| WebKit | 20 | 3.4 s | 0.24 s (0.5 s) | 3.4 s (3.1–3.7) |

The fit for Firefox reaches 8,000 turns below its shortest sample, and the two methods differ by 0.4 s, which is as large
as the margin under 5 s. That is why Firefox is left open. Firefox also needs about 75 ms to deliver 1,000 one-turn
messages to the page, so roughly 2.3 s of a 30,000-turn rejoin is delivery alone. Shortening that needs batched turns on
the wire (a `PROTOCOL_VERSION` bump).

**12 minutes.** Not measured again: every sample meant for this case was taken at 38,000 turns or more. Under proxy A at
that length, control took 14–16 s in Chromium, 18–25 s in WebKit and 26–35 s in Firefox. These say nothing about the
10 s budget at 14,400 turns.

Of the options above, 1 and 2 are now built.

## Firefox measured at the budget's length (2026-12-24)

**Result: the 25-minute budget is met in Firefox on this machine**, with about 0.2–0.7 s to spare. This replaces the
Firefox estimate above.

`measure:rejoin --browsers firefox --groups 30000:4:full,30000:4:full --max-outside-cpu 0.6` on commit `5b74124` (the
code merged in PR #36): two live matches of four samples each, on an otherwise idle machine. Other processes used 0.05–0.22
CPUs on average during each sample. Times are milliseconds after socket open.

| Samples | Turns | Units | Turns delivered, median (range) | Control, median (range) | Control scaled to 30,000 turns, median (range) |
| --- | --- | --- | --- | --- | --- |
| 8 | 30,341–32,355 | 74–80 | 2,357 (2,234–2,421) | 4,601 (4,315–4,788) | 4,417 (4,218–4,488) |

One sample of an earlier run took 5,673 ms at 32,883 turns. Other work had kept most of the CPU busy until about a
minute before, and used 1–2 CPUs during it. So a busy machine can go over the limit, and this result says nothing about
slower ones.

Not measured at this length after the client changes: Chromium (one sample, 3.0 s) and WebKit (estimate 3.4 s). The
12-minute low-tier case is still open.

**Turn batching on the wire is not built.** It was to follow only if Firefox missed the limit. A prototype on a lighter
synthetic match saved about 0.6 s of 4.2 s in Firefox (batches of 256 turns); the sim worker alone needed 3.2 s, which no
wire change removes. It stays an option if real players turn out slower.

## Revisit when

- p95 rejoin time exceeds 5 s (this needs a rejoin-time metric, which does not exist yet), low-tier devices become a
  launch target for long team games, or a mode allows larger armies. Consider (c).
- Something else needs to load a peer's state, such as shared save games.
