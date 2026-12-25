# ADR-0010: Netcode transport — WebSocket relay as turn-ordering authority

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Faultline is a deterministic lockstep RTS (see the determinism and sim ADRs): every client runs the
same 20 Hz simulation in a Web Worker and only player *commands* cross the network. The GDD sets
the target of a 3-tick (150 ms) input delay, ~20 B per command and ~2 MB of traffic for a 15-minute
match. It also notes that hidden browser tabs are throttled and that a silent player must be handed
to the AI after 10 s.

We need to decide four things: who decides the order of commands, which transport carries them, how
we cope with lag and stalls, and how desyncs are detected and reported. Constraints:

- Must work inside portal iframes (itch.io, CrazyGames, Poki) and behind corporate NATs and proxies.
- 1v1 up to 3v3 (6 players), plus spectators.
- No player may be able to stall a match indefinitely or lag-switch for advantage.
- Wire formats are shared by TS (`packages/protocol`) and Go (`server/internal/protocol`).

## Decision

### 1. The relay is the ordering authority (server-stamped turns)

Clients send commands to the relay tagged with the tick they *intend* them for. The relay owns the
match clock. Every **turn** (one sim tick, 50 ms) it closes the bucket and broadcasts a `TURN`
packet holding every command accepted for that tick, in relay-received order. Clients run tick `T`
only after receiving `TURN(T)`. There is no peer-to-peer consensus and no per-client "ack all peers"
step, so one slow peer cannot block the others' input from being ordered.

- A command that arrives after its tick has closed is **re-stamped** to the next open tick (and the
  client is told the new tick via `CMD_ACK`) instead of being dropped. Players never lose clicks.
- The relay does not run the simulation. It validates framing, rate and basic structure only
  (see ADR-0017).

### 2. Transport: WebSocket now, WebTransport/WebRTC later

WebSocket over TLS (`wss://relay-<region>.faultline.gg/v1/match/<matchId>`) is used for v0.3–v1.0.
It works in every target browser, through proxies and inside iframes. Head-of-line blocking costs
little because lockstep needs ordered, reliable delivery anyway.

WebTransport (datagrams + streams) and WebRTC DataChannels are kept as **optimizations only**,
behind a `Transport` interface in the client, after v1.0 and only if the p95 RTT data shows a gain.
The protocol is transport-agnostic: the same frames go over any byte stream.

### 3. Adaptive input delay

Input delay `D` (ticks) is chosen by the relay and announced in every `TURN` header:

```
D = clamp(ceil(rtt_steady_max / 50 ms) + 1, 3, 12)   // default 3 (floor = brief §2)
```

- `rtt_steady_max` is the worst player's steady RTT: the eighth highest of their last 20 samples (`PING`/`PONG` every
  second). The seven highest are ignored because a lost packet stalls the TCP stream and inflates a few samples to
  several times the real RTT. While the window is short the lowest samples count, and none do before the third. A
  lasting rise therefore takes about 8 s to raise `D`.
- The full RTT counts, not half: the client stamps a command from the last turn it received, so the command needs that
  turn's downlink plus its own uplink. The extra tick covers relay batching and jitter.
- A `D` that is too low is cheap, because a late command moves to the next open turn (§1). A `D` that is too high delays
  every command of every player.
- *Amended 2026-12-23.* The original formula used half the p90 RTT over 5 s. The relay used smoothed RTT + 2 × variance,
  which reached 8–12 ticks in the soak below, where the real RTT needs 3.
- *Amended 2026-12-24.* Five samples were ignored before. In the soak below about 4.6% of samples exceed 150 ms,
  independently of each other, so six of 20 were slow in some window in about one run in five, and `D` reached 5 for
  everyone. Ignoring seven makes that about 1 run in 500. The cost is more late commands for a player whose link is slow
  25–40% of the time; those move to the next open turn (§1).
- `D` rises immediately to the target and falls by −1 at most every 5 s, so it changes smoothly.
- Local feedback is instant: selection, move markers, UI sounds and "ghost" orders render on the
  main thread at once. Only the sim effect waits for `D`.
- Spectators receive turns with a fixed extra delay (ADR-0014), so `D` ignores them.

### 4. Stall policy

| Situation | Behaviour |
|---|---|
| Client missing `TURN(T)` | Client sim waits; render keeps interpolating; after 250 ms show "Waiting for server…" |
| A player sends nothing (no commands, no `PING`) for 3 s | Relay keeps issuing turns (an empty bucket is a valid turn). Others see that the player lost connection, and the time left until the AI takes over. *Amended 2026-12-25 by [ADR-0038](0038-tell-players-when-another-player-goes-silent.md); it was a "connection unstable" badge* |
| Silence for 10 s | Relay emits `PLAYER_CONTROL{slot, mode: AI}` as a command inside a turn. Every sim switches that slot to the built-in AI on the same tick, deterministically |
| Player returns | Reconnect flow (ADR-0014); on catch-up, relay emits `PLAYER_CONTROL{slot, mode: HUMAN}` |
| Silence for 120 s (ranked) | Player forfeits; match continues for remaining players/AI |
| Relay overloaded / own lag | Relay never stalls the clock for one player; it only paces turns if *its* event loop lags (> 100 ms), which is alarmed |

Because the relay keeps the clock, a hidden tab cannot pause the match for everyone. The hidden
client falls behind, and on return it fast-forwards through the buffered turns. The worker sim
clock is not throttled the way `setTimeout` on the main thread is.

### 5. Hash exchange and desync reports

- Every `HASH_INTERVAL` ticks (default 50 = 2.5 s, set in the match settings) each client sends
  `HASH{tick, hash32}`. The hash is the sim state hash (FNV-1a/xxhash32 over the typed arrays).
- When the relay has every hash for a tick and they differ, it broadcasts `DESYNC{tick}`. A majority
  hash (if there is one) marks the outliers.
- On `DESYNC`, each client uploads a **desync report**: versions triple, seed, full command log up to
  `tick`, the last 2 snapshots, per-system sub-hashes (units, terrain, pathing, PRNG states), and the
  UA string. Size ≤ 1 MB gzipped. It goes to `POST /v1/desync` on the API (ADR-0011).
- The match then ends as "no contest" in ranked. In casual matches the majority continues and outliers resync from a majority snapshot.
  - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* Outliers resync by rebuilding from tick 0 and the turn log.

### 6. Wire format summary

**The byte-level source of truth is [`packages/protocol/WIRE.md`](../../packages/protocol/WIRE.md)**,
implemented in `packages/protocol` (TS) and `server/internal/protocol` (Go), cross-checked by the
golden vectors in `server/internal/protocol/testdata/golden.json`. This section records only the
decisions the wire format must keep:

- Binary frames for the hot path (SUBMIT client→relay, TURN relay→client, HASH, PING/PONG);
  JSON text frames for rare control messages (hello/welcome/reject, `start`, `inputDelay`, `desync`).
- Commands are ~20 B typical, body ≤ 512 B; the relay overwrites the player byte (no spoofing).
- Late commands are re-stamped into `max(targetTick, nextTurn)`, never dropped.
- **Anything that changes simulation state must travel inside a TURN**, so that the replay
  (= ordered TURN log, ADR-0014) reproduces the match exactly.

> **Known gap (v0.1 scaffold → fixed in v0.3, PROTOCOL_VERSION 2):** AI takeover is currently sent
> as a JSON `takeover{playerId, tick}` control message queued before `TURN(tick)`. That is
> deterministic live, but it is **not in the TURN log, so replays and reconnect fast-forward miss it**.
> v0.3 adds a relay-authored `PLAYER_CONTROL{slot, mode}` system command inside TURN (table in §4)
> and removes the JSON message. Tracked in `docs/plan/BACKLOG-v0.1.md` follow-ups / v0.3 roadmap.

`PROTOCOL_VERSION` is an integer in `packages/protocol/src/version.ts` and mirrored in
`server/internal/protocol/version.go`. A CI test encodes golden fixtures in TS and decodes them in
Go (and the reverse). If `HELLO` versions do not match the match's versions, the relay sends `reject` and closes with code 4000 + reason
and the client shows a "refresh to update" prompt (ADR-0013).

Bandwidth: an empty turn is about 8 B, ×20/s = 160 B/s down per client. At a peak of 5 commands/s
per player with 6 players (30 × ~20 B), plus headers and WebSocket framing, it is about 1–2 KB/s down.
That is the same order as the GDD's ~2 MB for a whole 15-minute match.

## Alternatives considered

- **Peer-to-peer lockstep (each client waits for all peers' inputs):** Rejected. It does not traverse NAT
  well in browsers, one bad link stalls everyone, lag-switching is easy, and there is no neutral
  party to apply AI takeover or forfeit.
- **Server-authoritative simulation (Go re-implements the sim):** Rejected. It would need two
  simulations to stay bit-identical forever, server CPU per match is about 100× higher, and bandwidth is far higher with
  many units and terrain edits.
- **WebRTC DataChannels from day one:** Rejected for now. It needs STUN/TURN infrastructure, has
  flaky iframe/enterprise support, and its unreliable mode brings no gain for strict ordered lockstep.
- **WebTransport from day one:** Rejected. Safari support is still unproven for us, and corporate
  proxies often block UDP/QUIC. Revisit after launch.
- **Fixed 150 ms delay:** Rejected. Intercontinental 2v2/3v3 would stall all the time. A fixed delay also
  wastes latency on LAN-quality links.

## Consequences

**Positive**
- One simple, debuggable authority. Stalls, forfeits, AI takeover and spectating all fall out of the
  relay clock.
- Small bandwidth and cheap relays (no sim on the server). One relay core handles hundreds of matches.
- Works anywhere a WebSocket works, including portals.

**Negative**
- All traffic adds a relay hop (+5–30 ms over a direct link). We mitigate this with regional relays (ADR-0011).
- TCP head-of-line blocking under packet loss shows as small hitches. Adaptive delay absorbs most of it.
- The relay is a single point of failure for a match. A relay crash ends the match (with snapshot-based recovery
  deferred to after v1.0).

## Verification

- `packages/protocol` ↔ Go golden-fixture round-trip tests in CI (every message type).
- Netem soak test (in `server/` integration): 6 simulated clients with 80 ms ± 20 ms and 1% loss for 15 min of matches.
  Required: 0 desyncs, chosen `D` ≤ 4, at most 25 turn gaps > 300 ms across all six clients, and no turn gap > 1000 ms.
  - *Amended 2026-12-23.* The original limit was "no turn gap > 300 ms". One TCP stream cannot meet it: when a packet and
    its retransmission are both lost, everything behind them waits 300–460 ms. At 1% loss that is 1 in 10,000 of
    the ~108,000 turn deliveries in a run, so about 10 gaps. Three measured runs had 6, 9 and 11; the same run without
    loss had none, and a longest gap of 71 ms. A shorter TCP retransmission timer did not help.
- Hidden-tab test (Playwright): background one client for 15 s. The AI takes over at 10 s ± 1 tick, and the
  client resyncs within 5 s of being foregrounded.
- Telemetry (ADR-0018): input delay p50 ≤ 3 ticks for same-region matches; desync rate < 1 per 1,000 matches.

## Revisit when

- Same-region p95 RTT is above 120 ms, or loss-related hitches show up in > 5% of matches. Then evaluate WebTransport.
- We add matches with more than 6 players, or a spectator count above 50 per match.
- A relay-crash rate above 0.1% of matches justifies hot relay failover.
