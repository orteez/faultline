# ADR-0038: Tell players when another player goes silent, without a protocol bump

- **Status:** Proposed
- **Date:** 2026-12-25
- **Deciders:** WS-NET
- **Related:** Amends [ADR-0010](0010-netcode-transport-relay.md) §4 and [ADR-0013](0013-versioning-and-release.md) §2;
  [ADR-0014](0014-replays-snapshots-reconnect.md) §5, [ADR-0026](0026-authoritative-match-descriptor.md),
  [ADR-0028](0028-match-tickets-and-session-identity.md), [ADR-0032](0032-ai-execution-tiers.md),
  [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md) §9,
  [ADR-0037](0037-retry-a-first-connection-until-the-client-speaks.md), [EXPERIENCE.md](../plan/EXPERIENCE.md) §6

## Context

When a player's connection dies, their army gets no new orders for 10 s, until the AI takes over. The others see nothing
in that time and cannot tell why. `EXPERIENCE.md` §6 promises a banner from 3 to 10 s, "Alex lost connection — AI takes
over in 7 s". ADR-0010 §4 promises a "connection unstable" badge at 3 s. Neither exists.

This ADR is about information only. The match does not pause or slow down, and no game rule changes.

### What the code does (`b795f3b`)

Paths: `net/`, `ui/` and `replay/` are under `apps/client/src/`, `relay/` and `wsserver/` under `server/internal/`.

| Fact | Where |
| --- | --- |
| Each slot has `lastSeen` and `connected`. Any message from the slot's current connection updates `lastSeen` | `relay/room.go:599`, `wsserver/server.go` (`reader`) |
| The relay pings every player once a second, so an idle player with a working link still answers | `wsserver/server.go:1015` |
| The AI takes over when `lastSeen` is more than 10 s old, whether or not the socket is closed. It can also take over at once, after a desync | `relay/room.go` (`Tick`), `relay/checkpoint.go` (`divergeLocked`) |
| The relay sends every turn on time, empty or not | `relay/room.go` (`Tick`) |
| A client that notices a drop retries after 0.2–1.2 s | `net/relay-client.ts` (`retryDelayMs`) |
| The client ignores a JSON message whose type it does not know. Every version 4 client has done so | `net/relay-client.ts:1081` |
| Broadcasts go to players only. Spectators get turns 600 ticks (30 s) late | `wsserver/server.go:874`, `:31` |
| The relay does not know who is eliminated | — |

**The rules contradict each other.** `WIRE.md` §5 has said since the first version that a new JSON control message "ignorable by
old peers" needs no bump. ADR-0013 §2, as amended on 2026-12-24, says that message types always need one. The guard
(`fl versions check`) follows ADR-0013 for Go's `control.go`, but does not look at `control.ts` at all.

### What a bump from 4 to 5 costs today

- **Every stored replay stops playing.** The bytes stay valid, but the client (`replay/flr.ts:81`) and devkit
  (`packages/devkit/src/replay/flr.ts:116`) require the exact version. A replay already stops at the next change of
  `SIM_VERSION` or content, since old sims are not kept (ADR-0013 §5 is not built). So a bump shortens lives that are
  short anyway. Accepting a range of protocol versions would avoid it.
- **A page reloaded during the deployment loses its match.** The new page sends version 5, the draining version 4 relay
  answers `protocol_mismatch`, and the client deletes its stored session (`net/relay-client.ts:1003`). The AI keeps the
  slot.
- **Pages already open** can finish, and reconnect, on the draining relay for up to 25 minutes. This assumes that their
  address still leads to that relay, which we have not checked for any hosting setup.
- **Old pages in the menu** get `version_mismatch` from the new api and must be refreshed. Nothing prompts them earlier,
  because the update manifest of ADR-0013 §4 is not built.

## Decision

**The relay will send players a small message, `playerQuiet`, when a slot has been silent for 3 s and again when it is heard from.
`PROTOCOL_VERSION` stays 4, under a new and narrow exception in ADR-0013 §2.**

### 1. The message

Relay → client, a JSON text frame like the others in `WIRE.md` §2.3:

```json
{ "type": "playerQuiet", "slot": 1, "takeoverInMs": 6980 }
{ "type": "playerQuiet", "slot": 1, "takeoverInMs": null }
```

- `slot` is 0..7. `takeoverInMs` is a u32, the time left until the AI takes over, or `null` when the slot has been heard from.
- It is only a notice. The takeover itself remains the `playerControl` command inside a turn (ADR-0010 §4).

### 2. When the relay sends it

`Room.Tick` decides, on the relay's clock, while the match runs. Each slot gets one flag, `quiet`.

| Situation | Relay |
| --- | --- |
| A human slot, not held by the AI, silent for 3 s or more, flag clear | Sets the flag, sends the time left |
| Flag set, and the slot was heard from again, by any message or a resume | Clears the flag, sends `null` |
| The AI takes over, for any reason | Clears the flag, sends nothing: the turn says it |
| The match ends | Sends nothing: `matchEnd` says it |

- **A closed socket changes nothing.** The relay knows of it at once, but most dropped clients are back in about a
  second, and a banner for each would only flicker. One rule covers a closed socket and a dead network.
- **Order.** In one tick, takeovers come first, then notices, then the turn. An order sets `lastSeen` when it arrives. So
  the `null` always goes out before the turn that carries a returned player's first order.
- **Flapping.** Setting the flag takes 3 s of silence, so a slot causes at most two messages in 3 s. No other limit
  is needed.
- **Delivery.** The frames are sent like pings, with `broadcastDroppable`. They can never fill a slow client's queue
  and get it disconnected. Losing one is harmless (§3).
- **Resume or reload during someone's silence.** The relay adds one `playerQuiet` for each *other* quiet slot, right after
  `resumeState` and before the history, so that the time left is not stale. This happens under the `dispatchMu` that
  covers the resume, so no change falls between.
- **First joins** need nothing: silence does not count before the match runs.
- **Spectators get nothing.** The notice is live and their picture is 30 s old. It would show a drop before it happens
  on their screen, and tell a player's friend something that the delay exists to hide. They still see the AI badge, and
  the return, from the turns. Delaying the notice by the same ticks is possible later.

### 3. What the client shows

The banner reads "Player 2 lost connection — AI takes over in 7 s", with one line per quiet slot.

- **Countdown.** The client adds `takeoverInMs` to its own monotonic clock on arrival and shows whole seconds, rounded up. No clocks are
  compared. The display runs late by the message's travel time, which does not matter.
- **At zero** the text becomes "AI is taking over…". The client never announces a takeover by its own clock.
- **The banner goes** on `null`, when the sim shows that the AI holds the slot (then today's badge appears), when the
  match ends, when this client's own connection drops, and in any case 2 s after zero. That last rule covers a lost
  `null`.
- **Return at 9.9 s.** The relay decides. If it reads a message before the tick in which 10 s have passed, it sends
  `null` and there is no takeover. The banner may have said "taking over" for a moment, then goes. Otherwise the AI
  takes over, and "Player 2 is back" follows later, as today.
- **Return before a takeover** shows no toast. "Is back" stays reserved for control returning from the AI.
- **Early takeover** (a desync): the badge replaces the banner at once, whatever the countdown said.
- **Ignored:** the client's own slot, which has its own banner, and eliminated players, who may close the page without
  anyone needing to know. The relay cannot filter those, but the sim knows them. While the client catches up, the banner stays hidden.

This replaces both the banner of `EXPERIENCE.md` and the badge of ADR-0010 §4. Two displays for one fact are not needed.

### 4. Why no bump, and the rule that allows it

A bump separates peers that would misread each other. Here none can:

| Client | Relay | Result |
| --- | --- | --- |
| New | New | The banner shows |
| New | Old | No message arrives. As today |
| Old | New | The message is ignored. As today |

ADR-0013 §2 gets one more exception. **A new relay → client JSON message needs no bump if all of these hold:**

1. Ignoring or losing it changes only what is displayed: no turn, order, hash, vote, hand-back or reply depends on it.
2. Every client released with the current `PROTOCOL_VERSION` ignores unknown JSON types, and a test holds that in place.
3. A client that never receives it works as before.

Client → relay messages, new fields in existing messages, and binary frames still need a bump. `botHost` fails rule 1, so its bump was
right: an old client chosen as host would have left the bots idle. `WIRE.md` §5 will state this rule instead of its own wider one.

**The guard must check this, not trust it.** `fl versions check` accepts the change without a bump only if:

- every commit that touches a wire file has the trailer `Wire-Format: ignorable-message`;
- the only wire files changed are `control.go` and `control.ts`, which the guard starts to watch;
- `control.json` keeps every existing vector unchanged and only gains some, and all other vectors are untouched. Their Go generator,
  `contract_test.go`, may change with it.

Whether rule 1 holds remains the reviewer's judgement.

### 5. Names: not here

The banner says "Player 2", like today's badge and toast. Names are worth having, but this message must not wait for them or carry them.

- **Not in the descriptor.** It accepts no unknown key, so names need a new descriptor version. They would change the
  descriptor hash that relay and tickets compare, and stay in every replay as part of the match setup.
- **Not in `welcome`.** That is a new field, so a bump. The relay knows no names today and would need them in the ticket.
- **Recommended later: the api's grant.** The api already knows the names, and lobbies already show them. It can return
  them beside the descriptor, and the client can keep them in `sessionStorage` for the match page. No relay, ticket or
  `PROTOCOL_VERSION` is involved. That needs its own small decision on spectators, on filling the replay's existing `names`
  block, and on anonymising (ADR-0018).
- **Names are untrusted text.** The api removes unprintable characters and limits the length, but does not stop
  look-alike or offensive names. They must be shown with `textContent` only.

### 6. What to batch

Nothing, since there is no bump. When one comes for another reason, take these together:

| Change | From | Why not now |
| --- | --- | --- |
| Remove `snapshotRequest`, `snapshotUpload`, `snapshotRejected`; reduce `resumeState` to `currentTurn` | ADR-0034 | Dead code that costs players nothing |
| `hello.resumeFrom` instead of the `from` parameter | ADR-0036, alternative 1 | A gain in form only |
| First resume token chosen by the client | ADR-0037, alternative 2 | Closes a very small gap |
| History in batches | ADR-0035, a shelved draft | Needs its own measurement first |

**Before that bump,** replays should accept a range of protocol versions as long as the command encoding is unchanged.
It needs no bump, and removes the largest cost.

### 7. Abuse

- **Faking a drop is possible.** A changed client can stop answering while it still receives turns. The others then see
  the banner. The price is real: any order ends the silence, and after 10 s the AI has the army. The gain is a bluff of at
  most 7 s at a time. Units go on with orders given before, so an army may still move under the banner. The relay
  schedules orders at most 2 s ahead, so none given before the silence can *start* under it.
- **An opponent learns that the army is not being commanded,** up to 7 s earlier than now. That is a real, small
  advantage. We accept it because the opponent sees the AI badge at 10 s anyway, and because in a 1v1 the opponent is
  the only one there to tell. The banner names no place and reveals nothing hidden by fog.
- **No new input.** Clients send nothing new, and the relay ignores a `playerQuiet` from a client like any unknown type.

### 8. Versions and deployment

`SIM_VERSION`, `CONTENT_VERSION` and `PROTOCOL_VERSION` do not change. Nothing enters a turn, the sim or a replay. Relay
and client can be deployed in either order.

**Text amended when this is accepted:** ADR-0010 §4 (the 3 s row) and ADR-0013 §2. With the code: `WIRE.md` §2.3 and §5,
`EXPERIENCE.md` §6 (3–10 s, and "Player 2" until names exist), and the `fl versions check` row in `DEV-TOOLS.md`.

## Alternatives considered

1. **The same message with `PROTOCOL_VERSION` 5.** Follows ADR-0013 as written. *Rejected because* it separates peers
   that work together, at the cost listed above, for a banner.
2. **The client infers silence from the turns.** *Rejected because* it cannot. Turns arrive on time whoever is silent, and hold only orders. A player who
   watches a battle for 5 s looks exactly like one whose cable is out. The signs that differ, `PONG` and `HASH`, reach only
   the relay.
3. **Hide the status in something that exists:** a new `quickPing` kind, an extra field in `inputDelay`, or a special
   `PING` nonce. *Rejected because* old clients would show or answer nonsense in some of these, and all give a documented message
   a second meaning only to avoid a check.
4. **A system command inside a turn.** *Rejected because* it would enter the sim and every replay, and change
   `SIM_VERSION`.
5. **Wait for the next bump.** *Rejected because* none is planned, and the message does not need it.
6. **Tell teammates only.** *Rejected because* a 1v1 would show nothing, which is where the silence is most puzzling.
7. **Send on a closed socket at once.** *Rejected because* of the flicker (§2).

## Consequences

**Positive**

- The others learn within about 3 s why an army stands still, and when that ends.
- Two contradicting version rules become one, and `control.ts` is no longer outside the guard.

**Negative / costs**

- ADR-0013 §2 has a third exception. Each makes "does this need a bump?" harder to answer.
- Two players in one match may see different things until both pages are new.
- **The banner can go too early.** A player who reloads is heard from at once, but gives no orders until the sim has
  caught up. The army then stands still without a banner.
- If the silent player hosts the bots, those stand still too, and the banner does not say so.
- "Lost connection" is a guess. A frozen page or a faked silence looks the same to the relay.

## Verification

**Relay unit tests (Go, fake clock)**

- No notice at 2.9 s. At 3 s exactly one, with about 7,000 ms. The same with the socket closed and open.
- Heard from at 9.9 s: `null` and no takeover. Not heard from: takeover after 10 s and no `null`.
- An order from a quiet slot: `null` comes before the turn that holds the order.
- A desync takeover during silence clears the flag without a message. A later hand-back sends none either.
- Never for bot slots, AI-held slots, or a room that has not started. A slot that flaps for 60 s stays within two messages per 3 s.
- A silence limit of 3 s or less gives no notice.

**Relay transport tests (`-race`)**

- Every player gets the frame, spectators never do.
- A resume during another player's silence gets `welcome`, `resumeState`, `playerQuiet`, then turns. It never names the resumer.
- A client that stops reading is not disconnected because of these frames.

**Golden vectors.** `control.json` gains valid messages with a number and with `null`, and invalid ones: slot 8, a
negative, a fractional and a missing `takeoverInMs`. Go generates them and TypeScript must agree. The existing vectors do
not change.

**Guard tests.** The trailer with an added vector passes. A changed or removed old vector, another wire file, a missing trailer, or an uncommitted
edit fails. A change to `control.ts` alone, without the trailer, fails.

**Client unit tests (fake clock)**

- An unknown JSON type causes no error, reply or reconnect. This is rule 2 of §4.
- The countdown text at 7, 0.1 and 0 s; each way the banner goes, including 2 s after zero with no `null`.
- Own slot, eliminated player, two quiet slots, catching up, own connection lost.

**Real-relay browser test (CI, three browsers).** Two players in a 1v1. `routeWebSocket` holds back everything the guest
sends, while its socket stays open. The host shows the banner for Player 2. The guest's frames are released before 10 s: the banner goes, no
badge appears, and both reach the same checkpoint hash. They are held again, past 10 s: the banner gives way to the AI badge, and
"Player 2 is back" follows the release. The test asserts order, not exact times.

`pnpm fl golden check` passes without an update, and `pnpm fl versions check --base origin/main` passes without a bump.

**Not measured:** how often players go silent for 3 s or more, and how often they return before 10 s. The 3 s come from
`EXPERIENCE.md` and ADR-0010, and the 2 s after zero are chosen.

## Revisit when

- `PROTOCOL_VERSION` is bumped for another reason: take the list in §6.
- Players report banners that come and go on poor links, or use the banner to bluff. Then raise the 3 s, or tell teammates only.
- A second message wants the exception in §4 and rule 1 is hard to judge for it. Then replace it with negotiated features.
- Names reach the match page.
