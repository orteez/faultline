# Faultline wire format (PROTOCOL_VERSION = 4)

This file is the single source of truth for the network wire format. The TypeScript
implementation lives in `packages/protocol/src/` and the Go mirror in
`server/internal/protocol`. Any change to the format below **must** bump
`PROTOCOL_VERSION` in both places, except in the few cases listed in §5.

All integers are **little-endian**. `u8/u16/u32` are unsigned, `i8/i16/i32` are
two's-complement signed. There are no floats on the wire. Fixed-point values are
Q16.16 stored in an `i32` (1.0 == 65536).

## 1. Transport

One WebSocket per player. Two frame kinds are used:

- **Text frames** carry JSON control messages (handshake, lobby, errors). Rare, so readability wins.
- **Binary frames** carry the hot path (commands, turns, hashes, pings). Exactly one message per frame.

The URL is `/ws?match=ID`. The relay serves the same endpoint, with the same handler and frames, on a second path,
`/ws/<n>?match=ID`, and does not read `n` (ADR-0039). A client uses it with an `n` it has not used before, so that a
browser does not hold the attempt back for earlier failures. It never depends on it alone: it uses `/ws` until a `welcome`
has come on a new path, and comes back to `/ws` when new paths stop working. An older relay may refuse the new path
(404): that costs waiting, never the connection.

There is one optional parameter:

- `from=F` (ADR-0036), sent with a resume or by a spectator that still holds its sim. `F` is the first tick the
  client has not received, as a plain decimal. The relay then starts the turns at `F` instead of 0 (§2.3). It
  starts at 0 whenever `0 < F <= currentTurn` does not hold, the parameter is repeated or malformed, the connection is a
  first join, or the slot's sim is not to be trusted. It never refuses a connection over `from`, and an older relay
  ignores it. The client learns the relay's choice from the first TURN.

## 2. Handshake (JSON text frames)

Client → server, first frame after the socket opens:

```json
{
  "type": "hello",
  "protocolVersion": 4,
  "simVersion": 5,
  "contentVersion": 305419896,
  "matchId": "abc123",
  "token": "opaque-or-empty",
  "clientBuild": "0.1.0-alpha.0",
  "resume": true,
  "resumeToken": "00112233445566778899aabbccddeeff",
  "playerId": 0,
  "role": "player"
}
```

- `protocolVersion`, `simVersion`: integers. `contentVersion`: u32 integer (FNV-1a of canonical content JSON).
- Optional fields: `resume` (boolean, reconnect to an active match), `resumeToken` (32 lowercase hex chars from the
  last `welcome`; required by the relay when `resume` is true, ADR-0028), `playerId` (ignored on resume: the token names
  the slot), `role` (`"player"` | `"spectator"`), `descriptor` (MatchDescriptor v1; only an unverified development relay reads
  it, taking the first joiner's. A verified relay takes it from the ticket and ignores this field).
- The relay rejects the connection if `protocolVersion` differs from its own. `simVersion`
  and `contentVersion` must match **every other player in the match** (the relay compares,
  it does not need to know the values itself).

Server → client on success:

```json
{
  "type": "welcome",
  "playerId": 0,
  "descriptor": { "v": 1, "...": "see §2.1" },
  "resumeToken": "00112233445566778899aabbccddeeff",
  "tickHz": 20,
  "inputDelayTicks": 3,
  "hashIntervalTicks": 50,
  "startTick": 0
}
```

`descriptor` replaces the v2 `seed` and `playerCount`. `resumeToken` is 128 random bits as 32 lowercase hex chars, or
`""` when the connection cannot resume (spectators). The relay stores only its SHA-256, issues a new one on each
resume, and keeps the previous one valid until the client's first message on the new connection (ADR-0028).

Server → client on failure (socket is then closed with code 4000 + reason index). `setup_mismatch` can also follow
`welcome`, when a tick-0 hash disagrees; no TURN has been sent at that point.

```json
{ "type": "reject", "reason": "protocol_mismatch" }
```

| Code | Reason              | Meaning                                                            |
| ---: | ------------------- | ------------------------------------------------------------------ |
| 4000 | `protocol_mismatch` | `protocolVersion` differs from the relay's                         |
| 4001 | `sim_mismatch`      | `simVersion` differs from the match                                |
| 4002 | `content_mismatch`  | `contentVersion` differs from the match                            |
| 4003 | `match_full`        | No free slot                                                       |
| 4004 | `bad_token`         | Ticket invalid or expired                                          |
| 4005 | `match_not_found`   | No such room                                                       |
| 4006 | `setup_mismatch`    | Ticket descriptor differs from the room's, or tick-0 hashes differ |
| 4007 | `bad_resume_token`  | Resume token missing, unknown or superseded                        |
| 4008 | `slot_claimed`      | The ticket's slot is claimed and confirmed (§2.2); resume instead  |
| 4009 | `match_ended`       | The room has ended                                                 |
| 4010 | `server_draining`   | The relay is shutting down and takes no new rooms                  |

### 2.1 MatchDescriptor v1 (ADR-0026)

The only input to `new Sim(...)` for online play, spectating and replays.

```json
{
  "v": 1,
  "matchId": "m1",
  "versions": { "sim": 6, "protocol": 4, "content": 305419896 },
  "seed": 123456789,
  "mode": "1v1",
  "map": { "id": "sunlit-canyon", "hash": 2166136261 },
  "slots": [
    { "slot": 0, "team": 0, "leader": "terra", "controller": "human" },
    { "slot": 1, "team": 1, "leader": "mara", "controller": "bot", "bot": "hard" }
  ],
  "rules": { "disasters": "off", "startingSupply": 600, "allowUnitlessTerraform": false, "fog": false }
}
```

- Every key shown is required and no other is allowed; `bot` is present if and only if `controller` is `"bot"`.
- Strings (`matchId`, `map.id`, `leader`, `bot`) match `^[A-Za-z0-9._:-]{1,64}$`.
- `seed`, `versions.*` and `map.hash` are u32. `startingSupply` is 0..1000000.
- `mode`: `1v1`, `2v2`, `3v3` (exactly 2, 4, 6 slots, split evenly between teams 0 and 1) or `coop` (1..8 slots).
- `slots[i].slot == i`; `team` is 0..7. `disasters`: `off` | `light` | `chaos`.
- `fog` is team fog of war (ADR-0033), a boolean.
- **Canonical encoding:** UTF-8 JSON, keys sorted at every level, no whitespace, integers in plain decimal (the bytes
  are always ASCII). **Descriptor hash:** FNV-1a 32 of those bytes.
- Tick 0: after building the sim each client sends `HASH{tick: 0}`; the turn clock starts only when all human slots
  agree.

### 2.2 Ticket claims (ADR-0028)

Tickets are opaque to this format and travel in `hello.token`. Signing (Ed25519) and encoding belong to the `auth`
package. A ticket lives 60 s and carries:

| Claim        | Value                                               |
| ------------ | --------------------------------------------------- |
| `kind`       | `"play"` or `"spectate"`                            |
| `accountId`  | Account admitted                                    |
| `matchId`    | Equals `descriptor.matchId`                         |
| `slot`       | The slot a `play` ticket claims; unused to spectate |
| `descriptor` | MatchDescriptor v1                                  |
| `exp`        | Expiry, Unix seconds                                |

A claim is provisional until the slot is **confirmed** (ADR-0037): by the first WebSocket message after `hello` on the
slot's current connection (control frames do not count), or by a successful resume. Until then the ticket claims the
slot again: a new `welcome` and resume token, and the old connection is closed. The token before it stays valid until
the first message on the current connection. A client therefore sends nothing but `hello` on a connection until it has
received `welcome` and stored its token.

### 2.3 Control messages

Other JSON messages are not part of the deterministic stream. Those below are validated by `parseControlMessage` (TS)
and `ParseControl` (Go). Integers are u32 unless stated. `tick` and `hash` follow the checkpoint definition in §3.

| `type`             | Direction      | Fields                              | Notes                                                                                                                            |
| ------------------ | -------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `resumeState`      | relay → client | `tick` `hash` `data` `currentTurn`  | See below                                                                                                                        |
| `snapshotRejected` | client → relay | `tick` `hash`                       | `resumeState` carried `data`, which was not loaded; see below                                                                    |
| `caughtUp`         | client → relay | `tick` `hash`                       | Slot returns to the human only if the hash matches                                                                               |
| `matchResult`      | client → relay | `tick` `winnerTeam` `reason` `hash` | `winnerTeam` -1..7 (-1 draw); `reason`: `elimination`, `control`, `timeout`                                                      |
| `matchEnd`         | relay → client | `reason` `winnerTeam` `tick`        | No TURNs follow. `reason`: `result`, `unresolved`, `abandoned`, `desync`, `time_limit`, `relay_shutdown`; `winnerTeam` -1 = none |
| `botHost`          | relay → client | `slot` `bot`                        | Run the bot of `slot` (0..7; `bot` is its difficulty) and SUBMIT for it (ADR-0032)                                               |
| `botHostEnd`       | relay → client | `slot`                              | Stop running it                                                                                                                  |
| `playerQuiet`      | relay → client | `slot` `takeoverInMs`               | Players only, droppable; once a second while `slot` (0..7) is silent for 3 s or more (ADR-0038)                                  |

`playerQuiet.takeoverInMs` is the time left until the AI takes over the silent slot, never below 0. No message says
that the slot is back: the notices just stop, also when the AI takes over or the match ends. A closed socket makes no
difference, a slot the AI holds gets none, and spectators get none. A client ignores a type it does not know, so
`PROTOCOL_VERSION` stayed 4 (§5).

`resumeState` **always** follows a resume or spectate `welcome`, and may arrive on a live connection to resync an
outlier. The relay always sends `data: null`, `tick: 0` and `hash: 0`, followed by TURNs `S .. currentTurn - 1`.
After a `welcome`, `S` is the URL's `from` when the relay accepts it (§1) and 0 otherwise; if `from = currentTurn`
nothing is missing and the next TURN is a live one. Without a `welcome` it is a resync and `S` is 0. At `S = 0` the
client builds tick 0 from the descriptor and runs them (ADR-0034). A client never loads state from the network.

A resync follows a lost checkpoint vote, or a `HASH` or `caughtUp` for an AI-held slot that differs from the judged
hash (at most once until the slot is handed back).

The message still allows `data`, a base64 snapshot (at most 2 MiB decoded), because relays from before ADR-0034 send
it. A client answers it with `snapshotRejected` (the received `tick` and `hash`) and waits for the next `resumeState`, or
for turn 0, which it rebuilds from; such a relay then falls back to older snapshots and finally to `null`. A relay from after ADR-0034 ignores
`snapshotRejected`.

**Bot host (ADR-0032).** One connected human runs every `controller: "bot"` slot: at first the lowest human slot. It
keeps them while it stays connected and in control of its own slot, then the relay picks the lowest one that is. A
dropped socket ends the role, so a resumed client runs no bot until it gets `botHost` again. Bot slots send no tick-0
hash, checkpoint hashes or results, and do not count toward any quorum.

`start`, `inputDelay`, `desync`, `quickPing`, `chat`, ... are unchanged and defined by the relay.
`snapshotRequest{tick}` and `snapshotUpload{tick, hash, dataBase64}` are no longer used (ADR-0034): the relay asks for
no snapshot and ignores uploads, and a client ignores requests. Both go at the next `PROTOCOL_VERSION` bump. The legacy JSON
`takeover` message from v0.1 is superseded by the in-TURN `playerControl` command (`kind = 8`) so replays and reconnect
fast-forward reproduce AI takeovers bit-identically.

## 3. Binary messages

Every binary frame starts with a `u8 msgType`:

|  msgType | Name                               | Direction       | Layout after the msgType byte                       |
| -------: | ---------------------------------- | --------------- | --------------------------------------------------- |
|        1 | TURN                               | server → client | `u32 tick` `u16 cmdCount` `Command[cmdCount]`       |
|        2 | SUBMIT                             | client → server | `u32 targetTick` `u16 cmdCount` `Command[cmdCount]` |
|        3 | HASH                               | client → server | `u32 tick` `u32 stateHash`                          |
|        4 | PING                               | either          | `u32 nonce`                                         |
|        5 | PONG                               | either          | `u32 nonce` (echo of PING)                          |
|   6..127 | reserved                           |                 |                                                     |
| 128..255 | experimental / non-versioned debug |                 |                                                     |

### TURN (server-ordered lockstep)

The relay is the ordering authority. For every sim tick it emits exactly one TURN
(possibly with `cmdCount = 0`). Clients may only simulate tick `T` after receiving
TURN `T`. Commands inside a TURN are applied in the order they appear. The relay
orders them by arrival time and **overwrites the `player` byte of every command
with the sender's authenticated `playerId`** before forwarding. The one exception:
the bot host (§2.3) acts for a bot slot by sending it as `player`. A SUBMIT that
names a bot slot must name that one slot in every command and come from the bot
host, or the relay drops it whole. Each bot slot has a player's own rate, per-turn
and replay limits.

### SUBMIT

`targetTick` is the client's requested tick (`currentTick + inputDelayTicks`). The relay
schedules the commands into the earliest turn `>= max(targetTick, nextUnsentTurn)`.

### HASH

Sent every `hashIntervalTicks` ticks (default 50). `tick` is a checkpoint `T`: the state after exactly `T` ticks
(ticks `0..T-1`) and before `TURN(T)` is applied (ADR-0029). `HASH{tick: 0}` is the
tick-0 setup check (§2.1). `HASH{tick: 50}` is sent once `TURN(49)` has been
simulated, so the relay accepts `tick <= nextUnsentTurn`.
`stateHash` is the FNV-1a 32-bit hash produced by `Sim.stateHash()`.

## 4. Command encoding

Every command is a 4-byte header followed by a body:

```
offset 0  u8   kind
offset 1  u8   player     (overwritten by the relay)
offset 2  u16  bodyLen    (bytes of body that follow; lets the relay skip unknown kinds)
offset 4  ...  body (bodyLen bytes)
```

The relay never needs to understand bodies: it reads the header, validates
`4 + bodyLen` fits in the frame, enforces `bodyLen <= 512`, and forwards bytes.

Entity ids are `u16` (sim entity index). Cell coordinates are `u16` (grid x / y).
World positions are `i32` Q16.16 metres.

| kind | Name          | Body layout                                                      | Body bytes |
| ---: | ------------- | ---------------------------------------------------------------- | ---------: |
|    1 | move          | `u8 flags` `u8 n` `u16 unit[n]` `i32 x` `i32 y`                  |    10 + 2n |
|    2 | attack        | `u8 flags` `u8 n` `u16 unit[n]` `u16 target`                     |     4 + 2n |
|    3 | build         | `u16 hub` `u8 socket` `u8 buildingType`                          |          4 |
|    4 | train         | `u16 building` `u8 unitType` `u8 count`                          |          4 |
|    5 | terraform     | `u16 unit` `u16 cx` `u16 cy` `u8 radius` `i8 delta`              |          8 |
|    6 | castPower     | `u8 slot` `u8 reserved(0)` `u16 cx` `u16 cy` `u16 cx2` `u16 cy2` |         10 |
|    7 | stop          | `u8 n` `u16 unit[n]`                                             |     1 + 2n |
|    8 | playerControl | `u8 slot` `u8 mode`                                              |          2 |

Field notes:

- `flags` bit 0 = queue (shift-click append), bit 1 = attack-move (`move` only). Other bits must be 0.
- `n` is 1..255.
- `terraform.unit` = the Dozer/Beetle performing the edit, or `0xFFFF` for a direct
  (debug / prototype) edit. `radius` 1 means a 3x3 square (Chebyshev radius). `delta`
  is a signed level change (typically +1/-1).
- `castPower.slot` 0..2 = active powers, 3 = ultimate. For point-target powers
  `cx2 = cx` and `cy2 = cy`; line powers use both endpoints.
- `playerControl`: relay-authored system command (`player = 0xFF` in header). `slot` is
  the player slot `0..7`; `mode` is `0` (`human`) or `1` (`ai`). Clients must never
  submit `kind = 8` (the relay rejects it).
- `buildingType` / `unitType` are indices into the content tables ordered as in
  `@faultline/content` (stable while `contentVersion` matches).

Typical sizes (header included): terraform 12 B, move with 4 units 22 B,
build/train 8 B, castPower 14 B, stop with 2 units 9 B, playerControl 6 B.

### Worked example

Player 1 raises a 3x3 area at cell (10, 20) using no unit, inside TURN tick 300:

```
01                    msgType = TURN
2c 01 00 00           tick = 300
01 00                 cmdCount = 1
05 01 08 00           kind=terraform, player=1, bodyLen=8
ff ff 0a 00 14 00 01 01   unit=0xFFFF cx=10 cy=20 radius=1 delta=+1
```

## 5. Versioning rules

`PROTOCOL_VERSION` separates peers that cannot work together (ADR-0013 §2). Every wire change bumps it, unless every mix
of old and new peers still works as before. A new command kind always needs a bump: old clients cannot simulate it.

Only these need no bump, each with the proof that ADR-0013 §2 asks for:

- an optional URL parameter (§1);
- a second path for an endpoint that exists, used only in turn with the old path (§1);
- a codec fix that changes no byte;
- a new relay → client JSON type that every client of this version ignores, and whose loss changes only what is displayed.
