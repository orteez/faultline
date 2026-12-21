# Faultline wire format (PROTOCOL_VERSION = 2)

This file is the single source of truth for the network wire format. The TypeScript
implementation lives in `packages/protocol/src/` and the Go mirror in
`server/internal/protocol`. Any change to the bytes below **must** bump
`PROTOCOL_VERSION` in both places.

All integers are **little-endian**. `u8/u16/u32` are unsigned, `i8/i16/i32` are
two's-complement signed. There are no floats on the wire. Fixed-point values are
Q16.16 stored in an `i32` (1.0 == 65536).

## 1. Transport

One WebSocket per player. Two frame kinds are used:

- **Text frames** carry JSON control messages (handshake, lobby, errors). Rare, so readability wins.
- **Binary frames** carry the hot path (commands, turns, hashes, pings). Exactly one message per frame.

## 2. Handshake (JSON text frames)

Client → server, first frame after the socket opens:

```json
{
  "type": "hello",
  "protocolVersion": 2,
  "simVersion": 5,
  "contentVersion": 305419896,
  "matchId": "abc123",
  "token": "opaque-or-empty",
  "clientBuild": "0.1.0-alpha.0",
  "resume": false,
  "playerId": 0,
  "role": "player"
}
```

- `protocolVersion`, `simVersion`: integers. `contentVersion`: u32 integer (FNV-1a of canonical content JSON).
- Optional fields: `resume` (boolean, reconnect to an active match), `playerId` (slot being resumed), `role` (`"player"` | `"spectator"`).
- The relay rejects the connection if `protocolVersion` differs from its own. `simVersion`
  and `contentVersion` must match **every other player in the match** (the relay compares,
  it does not need to know the values itself).

Server → client on success:

```json
{
  "type": "welcome",
  "playerId": 0,
  "playerCount": 2,
  "seed": 123456789,
  "tickHz": 20,
  "inputDelayTicks": 3,
  "hashIntervalTicks": 50,
  "startTick": 0
}
```

Server → client on failure (socket is then closed with code 4000 + reason index):

```json
{ "type": "reject", "reason": "protocol_mismatch" }
```

Reasons: `protocol_mismatch`, `sim_mismatch`, `content_mismatch`, `match_full`, `bad_token`, `match_not_found`.

Other JSON messages (`start`, `inputDelay`, `desync`, `quickPing`, `snapshotRequest`, `snapshotUpload`, `resumeSnapshot`, `caughtUp`, `chat`, ...) are defined by the relay
and are not part of the deterministic stream. The legacy JSON `takeover` message from v0.1 is
superseded by the in-TURN `playerControl` command (`kind = 8`) so replays and reconnect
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
with the sender's authenticated `playerId`** before forwarding.

### SUBMIT

`targetTick` is the client's requested tick (`currentTick + inputDelayTicks`). The relay
schedules the commands into the earliest turn `>= max(targetTick, nextUnsentTurn)`.

### HASH

Sent every `hashIntervalTicks` ticks (default 50). `tick` is a checkpoint `T`: the state after exactly `T` ticks
(ticks `0..T-1`) and before `TURN(T)` is applied (ADR-0029). `HASH{tick: 50}` is sent once `TURN(49)` has been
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

- `flags` bit 0 = queue (shift-click append). Other bits must be 0.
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

- Changing any byte layout above → bump `PROTOCOL_VERSION`.
- Adding a new command kind is also a bump (old clients cannot simulate it).
- New JSON control messages that are ignorable by old peers do **not** require a bump.
