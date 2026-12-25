# ADR-0037: Retry a first connection, and let a ticket claim its slot again until the client speaks

- **Status:** Proposed
- **Date:** 2026-12-25
- **Deciders:** WS-NET
- **Related:** Amends [ADR-0028](0028-match-tickets-and-session-identity.md) §2;
  [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md) §4 (retry times) and §6 (the case it left open);
  [ADR-0030](0030-relay-match-lifecycle.md) (forming rooms), [ADR-0013](0013-versioning-and-release.md) §2

## Context

If a player's first connection drops before `welcome` arrives, nothing retries. The page shows "Could not reach the match
server." The match starts only when every human slot has reported its tick-0 hash, so one such drop stops the match for
everyone. There are two cases, and the client cannot tell them apart:

- **A: the relay never seated the player.** The ticket is unused. Sending `hello` again would work.
- **B: the relay seated the player, but `welcome` was lost.** The ticket now gets `slot_claimed`, and the resume token was
  in the lost message. The player is locked out, also after a reload.

ADR-0028 §3 solves B for resumes: the old token works until the client speaks on the new connection. The first join has no
such rule.

### What the code does (`3ccb31b`)

Paths: `net/` is `apps/client/src/net/`, `relay/` and `wsserver/` are under `server/internal/`.

| Fact | Where |
| --- | --- |
| Before the first `welcome`, a close is final and a hanging attempt has no time limit | `net/relay-client.ts:809`, `:756` |
| Every reject except `server_draining` deletes the stored session, ticket included | `net/relay-client.ts:941` |
| `Join` refuses any claimed slot | `relay/room.go:412` |
| The first frame on each connection already calls `Room.Confirm`. The check that the connection is current is a separate step | `wsserver/server.go:790–796` |
| A room that has not started ends as `abandoned` 60 s after its creation, or after 30 s with nobody connected. The others get `matchEnd` | `relay/room.go:756–761` |
| A released match id is refused for 120 s (`match_ended`) | `wsserver/server.go:41` |
| Silence, AI takeover and bot hosting only exist once the match runs | `relay/room.go:749` |
| A ticket lives 60 s. The api signs a fresh one on every lobby or queue poll, but the match page does not poll | `server/internal/api/formation.go:159` |

## Decision

**The client will retry a first join for up to 60 s, and the relay will let a valid ticket claim its slot again until the
client that holds the slot has spoken. No wire byte or JSON field changes.**

### 1. Relay: a claim is provisional until confirmed

Each slot gets one more flag, `confirmed`. It is set by either of these, and nothing clears it, not even a disconnect:

- the relay reads the **first WebSocket message after `hello`** on the slot's current connection. Any type counts,
  normally a `PING`, `PONG` or `HASH`. WebSocket control frames do not count, because the browser answers those itself;
- a **resume** succeeds for the slot. Its token can only come from a `welcome`.

Both prove that a client has a resume token. For that, the client must store the token before it sends anything, which it
does today. This is now a rule.

`Join` with a ticket for a claimed slot then does this:

| Slot | Result |
| --- | --- |
| Confirmed | `slot_claimed`, as today |
| Not confirmed | The slot is claimed again: new resume token, new `welcome`, `connected`, `lastSeen` set to now |

- **The old connection** is closed, as on a resume. Its late frames are ignored, and its `detach` does not disconnect the
  new one. Both work today, because they compare connections, not slots.
- **The old resume token** becomes the previous token of ADR-0028 §3 and works until the slot is confirmed. This covers a
  late `hello`: attempt 1 hangs, attempt 2 gets its `welcome`, then attempt 1's `hello` arrives and takes the slot. The
  client on attempt 2 is dropped and resumes with its token. Only one previous token is kept, so two late `hello`s within
  that short time would still lock the player out. We accept that.
- **Checking "current" and confirming become one step** under `dispatchMu`, which `attach` also holds. Today a new claim
  can land between the two, and the old socket's message would confirm a slot whose new `welcome` may be lost. If the
  connection is no longer current, the message is dropped. It is one lock per connection.
- **The match cannot have started.** A start needs a `HASH` from every human slot, and a `HASH` confirms. So an
  unconfirmed slot has no turns, no orders, no AI and no bot host, and a new claim has nothing else to reset. Bot slots
  still refuse tickets.
- **Deadlines stay.** A new claim does not extend the 60 s forming limit, which counts from the room's creation. If the
  player never returns, the others get `matchEnd` as today.
- **Development relay without tickets (`AnySlot`).** A retry carries no identity, and today it would take a *second*
  slot. `AnySlot` will first take the lowest slot that is claimed, unconfirmed and disconnected, then an unclaimed one.
  Here the old token is dropped at once, since the new client may be someone else. If the relay has not yet noticed the
  drop, the retry still takes a second slot. That is acceptable for development.

### 2. Client: retry until 60 s after the first attempt

- **When.** A first join is retried when the socket closes without a `reject`, or when an attempt hangs. That includes a
  failed upgrade, and a drop while `hello` waits for modules (`helloAfter`).
- **How.** The attempt limits (5, 10, then 15 s), the delays (0.2–1.2 s, 1 s, then 2 s, ±25%) and the `online` event are
  those of ADR-0036 §4. The wait for `helloAfter` still does not count towards an attempt. It happens once, at most 5 s.
- **What is sent.** The same first-join `hello`: ticket, `descriptor`, no `resume`, no `from`. The retry must not set
  `isReconnecting`, which would turn it into a resume without a token.
- **After `welcome`** the client stores the token and at once sends a `PING`. Without it, confirming would wait for the
  relay's next probe, up to 1 s. From here on, a drop is a normal resume.
- **When to stop.** No attempt starts later than 60 s after `connect()`. The ticket was signed before that, so it has
  expired by then. The client does not read the expiry itself, as its clock may be wrong.
- **Rejects are never retried.** Each is the relay's answer, not a lost connection. After an expired ticket the relay
  says `bad_token`. If this page has already retried, the text is "Could not join in time" instead of the advice to
  refresh, which cannot help.
- **No new ticket is fetched.** The forming limit ends the room at about the same time, so a newer ticket would rarely find
  a match to join.
- **Spectators** claim no slot, so only the client part applies. They fetch a new ticket before each retry, as on a
  reconnect, and stop after 60 s too.
- **A reload in this window** finds the ticket in `sessionStorage` with `playerId: -1` and joins again. That fails today in
  case B and works with §1. The 60 s start again, but the relay still checks the ticket. If `welcome` was already
  stored, the reload resumes.

**What the player sees.** The boot text changes from "connecting to match …" to "Connection lost. Trying again…". The
client reports `connecting` during retries and `closed` only when it gives up, so `main.ts` needs no new states. Then
"Could not reach the match server." appears, with a "Back to the game" link, which this screen lacks today.

### 3. Security

ADR-0028 protects a slot from everyone who does not hold its ticket or its token. That does not change.

- **Who can present a ticket.** The api signs a slot's ticket only for the account in that seat. It exists in the api's
  reply, the tab's `sessionStorage` and `hello`, never in a URL.
- **What a stolen ticket gains.** Today a thief who is first takes the slot for good. Now a thief can also take it in the
  short time between the owner's claim and the owner's first message. In return, the owner can take it back from a thief
  who has not spoken. The 60 s limit stays.
- **A live player cannot be evicted by ticket.** Once their first message is read, the ticket is useless, whatever
  happens to their connection later. A player who has a `welcome` but has not been heard can be displaced, before the match
  starts. They come back with the previous token, unless the thief has spoken first.
- **Stalling.** A player can claim again and again without speaking. That delays the others no longer than never sending a
  tick-0 hash, which is possible today and ends with the forming limit.
- **Two tabs with the same ticket** (a duplicated tab) may replace each other until one speaks. The other then gets
  `slot_claimed` or `bad_resume_token`.

### 4. Versions and deployment

**Nothing on the wire changes:** no byte, JSON field, message type, reject reason or URL parameter. `PROTOCOL_VERSION`
stays 4. `SIM_VERSION` and `CONTENT_VERSION` do not change. Only the relay's answer to a second claim differs.

| Client | Relay | Result |
| --- | --- | --- |
| New | New | A and B recover |
| New | Old | A recovers. B ends with `slot_claimed`, so the player is still locked out |
| Old | New | No retry. A reload within the ticket's life recovers both |

**Deploy the relay first.** Against an old relay, a client that abandons a slow attempt after 5 s may have been seated by
it, and its retry then gets `slot_claimed`. The old client would have waited and got in.

**Text amended when this is accepted:** ADR-0028 §2 ("claimed by ticket once") and its test "a used ticket cannot join
twice", and the row in ADR-0036 §6. With the code: `WIRE.md` §2 (`slot_claimed`, the `slot` claim), "once" in
`server/README.md`, the comment on `defaultHelloTimeout`, and `EXPERIENCE.md`.

## Alternatives considered

1. **Client retry only, no relay change.** *Rejected because* it fixes A only. In B every retry gets `slot_claimed`, and
   abandoning slow attempts would create more cases of B.
2. **A nonce or token chosen by the client, sent in `hello`.** The relay would accept a second claim with the same nonce.
   It is the most exact answer: it tells the same page from another holder of the ticket, and it works without tickets.
   *Rejected because* it adds a `hello` field, which needs a `PROTOCOL_VERSION` bump (ADR-0013 §2), for a gap that lasts
   until the first message. It would also have to be stored for a reload, next to the ticket, so a thief of one gets both.
3. **The client confirms with a new message, and the slot is seated only then.** *Rejected because* it adds a message type
   and makes old clients unable to join, while their first `PONG` already says the same.
4. **The relay releases an unconfirmed slot when its socket closes.** *Rejected because* a dead network may not close the
   socket for minutes, which is when it matters. It would also forget the token of a client that did get its `welcome`.
5. **Accept the ticket for its whole 60 s, confirmed or not.** *Rejected because* a stolen ticket could then evict a live
   player during the match.
6. **Get a fresh ticket from the api and retry.** *Rejected because* a fresh ticket names the same claimed slot, so B
   remains. It also puts the api on the recovery path, which ADR-0028 rejected.

## Consequences

**Positive**

- A short drop while joining no longer ends the match for every player. A reload in that window works too.
- First joins and resumes follow one rule: the old credential works until the client speaks.

**Negative / costs**

- "Once" in ADR-0028 becomes "until confirmed", which is harder to explain and to test.
- A ticket holder can displace a player who has not yet been heard (§3).
- A player whose server is down waits up to a minute for the final error, instead of seeing it at once.
- The client has two retry modes, first join and resume, that share timers but send different `hello`s.

## Verification

**How to produce the drop reliably.** To the relay, a lost `welcome` looks exactly like a client that sends nothing after
`hello`. No timing or test hook is needed:

- *Go:* send `hello`, read `welcome` as proof of the seat, send nothing, and close or keep the socket.
- *Browser:* `routeWebSocket`, as in `snapshot.spec.ts`. The first frame from the relay is `welcome`, so the slot is
  claimed. The route withholds it and closes both sides. For case A it closes before it forwards `hello`.

**Relay unit tests (`relay/`, fake clock)**

- A second `Join` before `Confirm` succeeds for the same slot. After `Confirm`, or after a resume, it gets
  `slot_claimed`, also when the slot is disconnected and once the match runs.
- After a second claim, both tokens resume. After `Confirm`, only the new one does.
- Repeated claims do not extend the 60 s forming limit. A bot slot still refuses.
- `AnySlot`: a retry gets its lost slot back, the old token fails, and a connected unconfirmed slot is not taken.

**Relay transport tests (`wsserver/`, `-race`)**

- Seat, stay silent, and claim again, with the first socket closed and still open. The old socket closes, its `detach`
  does not disconnect the new one, and the match starts for both players.
- Late `hello`: claim on 1, claim on 2, claim on 1's ticket again. The client of 2 resumes with its token.
- A message on the old socket racing a new claim, many times: either the claim gets `slot_claimed`, or the message is
  ignored and the slot stays unconfirmed. Never a new connection on a slot confirmed by the old one.
- `TestTicketAdmission` sends a `PING` and waits for the `PONG` before it expects `slot_claimed`.

**Client unit tests (fake sockets and clock)**

- A close before `open`, during `helloAfter` and after `hello` each retry with an identical first-join `hello`.
- Hung attempts end after 5, 10 and 15 s. No attempt starts after 60 s, and `closed` is reported once, only then.
- Each reject reason stops at once. `bad_token` after a retry has its own text.
- After `welcome`, the token is in storage before the first send, and that send is a `PING`. A drop then resumes.
- `close()` cancels a pending retry. A spectator refreshes its ticket for each retry.

**Real-relay browser test (CI, three browsers).** Two players launch a 1v1, and the guest's `welcome` is withheld as above.
The guest opens a second socket without `resume`, gets slot 1, and both reach tick 100 with equal hashes. A second case
withholds `welcome`, keeps the socket open and reloads the page, with the same result.

`pnpm fl golden check` passes without an update, and `pnpm fl versions check --base origin/main` passes without a bump.

**Not measured.** Nothing was built or run for this ADR. How often first connections drop is unknown. The 60 s limit
follows from the ticket, and the other times are those chosen in ADR-0036.

## Revisit when

- `PROTOCOL_VERSION` is bumped for another reason. Then alternative 2 costs little, and also covers several late `hello`s.
- The ticket's life or the forming limit changes, since the 60 s here depend on both.
- Relay logs show players who gave up while their room was still forming, or slots claimed again by another client.
