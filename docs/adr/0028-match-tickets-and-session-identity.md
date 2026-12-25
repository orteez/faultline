# ADR-0028: Slot-bound match tickets, resume tokens and service authentication

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-OPS
- **Related:** Amends [ADR-0011](0011-go-backend-services.md) (tickets); [ADR-0010](0010-netcode-transport-relay.md),
  [ADR-0014](0014-replays-snapshots-reconnect.md) §3 and §5, [ADR-0017](0017-anti-cheat-ranked-integrity.md) §2,
  [ADR-0026](0026-authoritative-match-descriptor.md), findings F3–F5 in the
  [architecture review](../design/arch-review-v0.4.md). [ADR-0037](0037-retry-a-first-connection-until-the-client-speaks.md)
  amends §2

## Context

ADR-0017 relies on the relay stamping every command with an authenticated slot. The current ticket scheme does not
authenticate slots. These problems were reproduced against the real `relay` and `api` binaries with verification on:

- **Slot takeover.** The api issues every ticket with `OpenSlot` (-1), and the relay skips the slot check when the slot
  is negative. A player sent `hello{resume: true, playerId: 0}` with their own slot-1 ticket. The relay accepted it and
  disconnected the opponent.
- **Reconnect fails after 60 s.** A resume presents the original ticket, which expires after `MatchTicketTTL` = 60 s.
  From then on every reconnect gets `bad_token`. ADR-0014 assumes a ticket refresh that does not exist.
- **Replay overwrite.** `PUT /v1/replays/{id}` has no authentication. A second anonymous `PUT` replaced a stored replay,
  while `GET` marks the URL as immutable for a year.

From reading the code:

- Spectators cannot join a verified relay. No endpoint issues a spectator ticket and the client removes `token`.
- Guest tokens and match tickets share one HMAC secret, so a compromised relay could mint guest accounts. ADR-0011 asked
  for Ed25519.
- The ticket travels in the page URL (`?token=`), so it reaches browser history and copied links.
- With no secret set, the relay accepts everyone and the api signs with a constant from the source code.

## Decision

**We will separate three credentials: a short-lived ticket that admits one account to one slot, a relay-issued resume
token that lasts as long as the match, and a service credential for relay-to-api calls. Each fails closed.**

1. **Ticket** (api → client → relay, TTL 60 s). Signed with Ed25519 from the Go standard library. Only the api holds the
   private key; relays hold the public key. Claims: `kind` (`play` or `spectate`), `accountId`, `matchId`, `slot`,
   `descriptor` (ADR-0026) and `exp`. `OpenSlot` is removed. Guest tokens stay HMAC-signed with a secret only the api
   knows.
2. **Join.** The relay seats the player in the ticket's slot. A ticket can claim its slot again until the
   client that holds the slot has spoken (ADR-0037). After that, connections to that slot must resume.
3. **Resume token.** `welcome` returns 128 random bits. The relay stores only its SHA-256, per slot. `hello.resume` must
   present the token, and the relay takes the slot from it and ignores `hello.playerId`. A new token is issued on each
   successful resume. The previous one stays valid until the client's first message on the new connection, so a dropped
   `welcome` cannot lock a player out. Tokens die with the room.
4. **Client storage.** Ticket and resume token live in `sessionStorage` and never in the URL. On boot the client reads
   the saved active match and resumes, which makes F5 work as ADR-0014 §3 intends. (`loadActiveMatch` exists but nothing
   calls it.)
5. **Spectators.** `POST /v1/matches/{id}/spectate` issues a `spectate` ticket. The relay picks the delay from the match
   mode, so a client cannot ask for a shorter one.
6. **Fail closed.** `relay` and `api` refuse to start without keys unless `FAULTLINE_DEV_INSECURE=1` is set. That flag
   also permits unauthenticated direct connect, and both services log it as a warning at startup.
7. **Service calls.** Relay-to-api requests carry a bearer service token from the environment. Match results and replays
   are accepted only with it, only for a known match, and are **write-once**: a second write returns 409. Player uploads
   use `POST /v1/replays`, need a guest token, and are stored as unofficial.

`hello` and `welcome` change, so this belongs in the `PROTOCOL_VERSION` 3 bump with ADR-0026 and ADR-0029.

## Alternatives considered

1. **Only pin the slot in the existing ticket.** *Rejected as the whole fix because* reconnect would still fail after
   60 s. Raising the TTL to match length would leave a long-lived bearer credential in URLs.
2. **Refresh tickets through the api on reconnect.** *Rejected because* it puts the api on the reconnect path, so an api
   outage would turn every network drop into a lost match.
3. **Keep one shared HMAC secret.** *Rejected because* every relay in every region would hold a key that can mint
   accounts. Ed25519 verification costs well under a millisecond per join.
4. **mTLS between relay and api.** *Deferred:* certificate handling is not worth it for two services.

## Consequences

**Positive**

- Knowing a match id, or being the opponent, is no longer enough to take a slot.
- Players can reconnect at any point in a match, with no api call.
- A leaked relay configuration cannot forge accounts or tickets.

**Negative / costs**

- One more key pair to generate, deploy and rotate. Relays must accept two public keys during rotation.
- Local development needs the insecure flag or a generated key.
- Closing the browser loses the resume token, because `sessionStorage` is per tab. That player cannot return to the
  match. Moving to another device is out of scope.

## Verification

- Relay integration tests: a slot-1 player cannot resume slot 0; a ticket cannot join
  again once the client has spoken; a resume succeeds 10
  minutes after joining; an old resume token fails once the new one has been used.
- API tests: replay `PUT` without a service token returns 401, and a second write returns 409.
- E2E: press F5 at tick 2,000 against the real relay. Control returns in < 5 s with matching hashes.
- Start-up tests: both binaries exit non-zero without keys and without the insecure flag.
- Grep test: the client never writes a ticket or resume token into a URL.

## Revisit when

- Linked accounts (v0.5) let a player prove identity from another device.
- Relays run on infrastructure we do not control.
