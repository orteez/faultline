# ADR-0038: Tell players when another player goes silent, without a protocol bump

- **Status:** Accepted
- **Date:** 2026-12-25
- **Deciders:** WS-NET, project owner
- **Related:** Amends [ADR-0010](0010-netcode-transport-relay.md) §4 and [ADR-0013](0013-versioning-and-release.md) §2;
  [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md), [EXPERIENCE.md](../plan/EXPERIENCE.md) §6

## Context

When a player's connection dies, their army gets no new orders for 10 s, until the AI takes over. The other players are
told nothing in that time. `EXPERIENCE.md` §6 promises them a countdown from 3 s on, and ADR-0010 §4 promises a
"connection unstable" badge. Neither exists.

What the code does (`dda8f3d`; `relay/`, `wsserver/` and `protocol/` are under `server/internal/`, `net/` and `ui/` under
`apps/client/src/`):

- Any message from a slot's current connection updates its `lastSeen` (`Touch`, `relay/room.go:599`). The relay pings every
  player once a second (`wsserver/server.go:1042`), so an idle player with a working link is never silent.
- `Room.Tick` gives a slot to the AI when `lastSeen` is more than 10 s old, whether or not the socket is closed
  (`relay/room.go:782`). Later in the same tick, the checkpoint loop can give a slot to the AI for a desync, or end the
  match (`relay/room.go:812-824`).
- Turns go out on time whoever is silent, so a client cannot see silence for itself.
- A client that sees its socket close retries after 0.2–1.2 s. On a dead network nothing closes the socket, and the client
  needs about 5 s to notice (`SILENCE_LIMIT_MS`, `net/relay-client.ts:38`).
- Every version 4 client ignores a JSON message whose type it does not know (`net/relay-client.ts:1081`).

**The version rules contradict each other.** `WIRE.md` §5 said that a new JSON message which old peers can ignore needs no
bump. ADR-0013 §2 said that message types always need one. The guard, `fl versions check`, follows ADR-0013 for Go's
`control.go`, but does not look at its TypeScript mirror `control.ts`.

**What a bump would cost.** Stored replays stop playing, because replays require the exact version. A page reloaded during
the deployment loses its match. Pages in the menu must be refreshed. All this applies only once the game is deployed. From
then on it is too much to pay for a line of text that old clients can safely miss.

## Decision

**While a player is silent for 3 s or more, the relay repeats a small message, `playerQuiet`, once a second. Clients show
the time left until the AI takes over. `PROTOCOL_VERSION` stays 4, under one restated rule in ADR-0013 §2.**

The match does not pause, and no game rule changes.

### 1. The message

Relay → client, a JSON text frame:

```json
{ "type": "playerQuiet", "slot": 1, "takeoverInMs": 6980 }
```

`slot` is 0..7. `takeoverInMs` is a u32: the time left until the AI takes over, never below 0. The takeover itself remains
the `playerControl` command inside a turn.

### 2. The relay

`Room.Tick` sends the notice for each claimed slot that the AI does not hold, that has been silent for 3 s or more, and
that had no notice in the last second. This needs one timestamp per slot.

- **It does so after the checkpoint loop,** so that a slot which the AI got in this tick, for silence or a desync, gets no
  notice, and neither does a match that has just ended.
- **There is no "back" message.** The notices stop when the slot is heard from, when the AI takes over, or when the match
  ends. A player who resumes gets the next notice within a second.
- **A closed socket makes no difference.** Most clients that see the close are back within about a second, and a line for
  each would only flicker.
- **Delivery** is by `broadcastDroppable`, like pings, so notices can never get a slow client disconnected.
- **Spectators get none.** Their picture is 30 s old, and a live notice would give away what the delay hides.

### 3. The client

**The client shows a slot's line while its last notice is under 2 s old and the sim does not show the AI holding the slot.**
The age is measured on the client's own monotonic clock.

- The line is "Player 2 lost connection — AI takes over in 7 s", with the last notice's time rounded up to whole seconds.
  At 0 it is "Player 2 lost connection — AI is taking over".
- It appears in the per-slot badge list, next to today's "AI commanding Player 2" (`takeoverBadges`,
  `ui/multiplayer-panel.ts:216`), not in the single `role="status"` banner. Several players can be silent at once, and the
  banner is needed for the client's own connection.
- While the AI holds the slot, the notice is hidden, not deleted. A client that has just resumed may show an old state in
  which the AI still holds a slot. When its sim catches up, the line appears.
- The client shows no line for its own slot or for an eliminated player.
- The name comes from the shared helper that turns a slot into a display name, once that is merged. Until then it is
  "Player 2".

### 4. One rule for `PROTOCOL_VERSION`

ADR-0013 §2 now has one rule in place of a rule with exceptions:

> `PROTOCOL_VERSION` separates peers that cannot work together. Every wire change bumps it, unless every mix of old and new
> peers still works as before. Only these qualify, each with its own proof: (a) an optional URL parameter; (b) a codec fix
> that changes no byte; (c) a new relay→client JSON type that every client of this version ignores, and whose loss changes
> only what is displayed.

`playerQuiet` is (c). With an old relay, a new client gets no notice. With a new relay, an old client ignores it. Both work
as they do today. `botHost` was not (c): an old client chosen as host would have left the bots idle, so its bump was right.

**The guard checks what it can.** It starts to watch `control.ts`. Without a bump, each commit that touches a wire file must
carry one of two trailers:

| Trailer | Files | Vectors and tests |
|---|---|---|
| `Wire-Format: unchanged` (b) | `protocol.go`, and now also `control.go` and `control.ts` | `testdata/`, `golden_test.go` and both contract tests (`contract_test.go`, `contract.test.ts`) are untouched |
| `Wire-Format: ignorable-message` (c) | `control.go` and `control.ts` only | `control.json` keeps every vector as it is, and each added one has a `type` that no valid vector had before. The other vector files are untouched. `contract_test.go`, which generates them, may change |

- **Harmless edits to `control.ts`:** comments and formatting pass without a trailer, as in every watched file. A rename or a
  refactoring uses `unchanged`.
- **A new field in an existing message fails.** The Go contract test builds the vectors from the structs, so a new field
  changes an old vector. An `omitempty` field would not, so that test must also refuse `omitempty` in control structs.
- **Still the reviewer's job:** that the message goes only from relay to client, that losing it changes only the display, and
  that `control.ts` reads no undocumented field from an old message.

### 5. Accepted consequences

The project owner approved both on 2026-12-25.

- **Opponents see the notice too,** and so learn up to 7 s earlier than now that an army has no commander. In a 1v1 the
  opponent is the only one there to tell. The line gives no position and nothing that fog hides.
- **Display-only relay → client messages that older clients ignore need no new `PROTOCOL_VERSION`.**

A changed client can fake silence. It gains a bluff of at most 7 s at a time, any order it sends ends the silence, and
after 10 s the AI has its army.

### 6. Build plan

1. **Protocol:** `playerQuiet` in `control.go` and `control.ts`, with vectors.
2. **Guard** (`packages/devkit/src/versions.ts`): the rules of §4. `isWireSource` also names
   `packages/protocol/test/golden.json`, which does not exist: remove that line. The Go vectors are covered by
   `isWireProof`, which gains `contract.test.ts`.
3. **Relay:** §2. **Client:** §3.
4. **Docs, with the code:** the `playerQuiet` row in `WIRE.md` §2.3; `EXPERIENCE.md` §6, the 3–10 s row (a line per player,
   not a banner); the `fl versions check` row in `DEV-TOOLS.md`.

`SIM_VERSION` and `CONTENT_VERSION` do not change. Relay and client can be deployed in either order.

## Alternatives considered

1. **The same message with `PROTOCOL_VERSION` 5.** *Rejected because* it separates peers that work together.
2. **One message at the start of the silence and one at its end.** *Rejected because* it needs a flag per slot, a special
   case for every resume, and a rule for a lost end message. Repeating needs none of these.
3. **Reuse something that exists,** such as a `quickPing` kind or a field in `inputDelay`. *Rejected because* old clients
   would show nonsense, or a documented message would get a second meaning only to avoid a check.
4. **A command inside a turn.** *Rejected because* it would enter the sim and every replay.
5. **Tell teammates only.** *Rejected because* a 1v1 would show nothing, and the silence is most puzzling there.

## Consequences

**Positive**

- Players learn within about 3 s why an army gets no orders.
- One version rule replaces two that disagreed, and the guard covers `control.ts`.

**Negative / costs**

- The line can stay for up to 2 s after the player is back, or longer if a slow link delivers old notices late.
- A player who reloads is heard from at once, but gives no orders until their sim has caught up. The army then stands still
  without a line.
- "Lost connection" is a guess. A frozen page looks the same to the relay.

## Verification

**False alarms.** In the reviewer's simulation of packet loss, gaps of 3 s or more in what the relay hears were rare except
on very bad links:

| Packet loss | Gaps of 3 s or more in 7.2 client-hours |
|---|---:|
| 2%, random | 0 |
| about 5%, in bursts | 4 |
| 10% | 75 |

How often real players go silent is not measured.

**Relay tests (Go, fake clock)**

- No notice at 2.9 s. From 3 s on, one per second with a falling `takeoverInMs`, never below 0. The same with the socket open
  and closed.
- Heard from at 9.9 s: no more notices and no takeover. Not heard from: a takeover after 10 s, and no notice in that tick.
- A desync takeover inside `Tick` while the slot is quiet: no notice in that tick or later.
- A resume just before a late tick, one that runs more than 10 s after the slot was last heard from: neither notice nor
  takeover.
- No notice for a bot slot, for a slot that the AI holds, or before the match starts.
- Over real sockets, with `-race`: every player gets the frame and no spectator does. A client that stops reading is not
  disconnected because of it.

**Vectors.** Valid: a normal notice, and one with 0. Invalid: slot 8, and a negative, fractional or missing `takeoverInMs`.

**Guard tests**

- Pass: a new type with its trailer; a refactoring of `control.ts` with `unchanged`; a comment there without a trailer.
- Fail: a new field in an existing message, both as a changed vector and as an added vector of an old type; a removed
  vector; another wire file; a missing trailer; an uncommitted edit.

**Client tests (fake clock)**

- **Old client:** an unknown type causes no error, reply or reconnect. Between `resumeState` and the first turn it also
  leaves open whether the client keeps its sim or rebuilds (`undecided`, `net/relay-client.ts`). These tests need no new
  code, so they prove it for the clients of today.
- The line goes 2 s after the last notice, and while the sim shows the AI holding the slot.
- A resume whose last state shows AI control: a notice that arrives then is hidden, and shown when the sim shows the human
  back within 2 s.
- Own slot, an eliminated player, two silent players, and the text at 7000, 6980 and 0 ms.

**Real-relay browser test (three browsers).** Hold back all that the guest of a 1v1 sends, with its socket open. The host
shows the line. Release before 10 s: the line goes, no AI badge appears, and both reach the same checkpoint hash. Hold again
past 10 s: the AI badge replaces the line. The test asserts order, not exact times.

## Revisit when

- Players report lines that come and go, or use silence to bluff. Then raise the 3 s, or tell teammates only.
- A new message wants rule (c) and it is hard to say whether losing it changes only the display.

**Later.** When `PROTOCOL_VERSION` is bumped for another reason, take these along: remove `snapshotRequest`,
`snapshotUpload` and `snapshotRejected`, and reduce `resumeState` to `currentTurn` (ADR-0034); move the `from` parameter
into `hello` (ADR-0036); let the client choose its first resume token (ADR-0037). Before that bump, let replays accept
several protocol versions as long as the command encoding is the same.
