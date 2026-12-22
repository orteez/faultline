# Faultline replay file: FLR2 (`formatVersion` 2)

The container of [ADR-0027](../../docs/adr/0027-canonical-replay-container.md). Codecs:
`src/replay.ts` and `server/internal/protocol/replay.go`. It is versioned by `formatVersion`,
not by `PROTOCOL_VERSION`; commands use the encoding of [WIRE.md §4](WIRE.md).

On disk and over HTTP the file is gzipped. The codecs work on the uncompressed bytes.
All integers are little-endian.

| Field           | Type                                                     | Rules                                              |
| --------------- | -------------------------------------------------------- | -------------------------------------------------- |
| magic           | `"FLR2"`                                                 |                                                    |
| formatVersion   | `u16`                                                    | 2                                                  |
| descriptor      | `u32 length`, bytes                                      | canonical MatchDescriptor JSON, ≤ 4096 bytes       |
| map             | `u32 length`, bytes                                      | 0 = not embedded; ≤ 1 MiB; FNV-1a 32 = `map.hash`  |
| startedAtUnixMs | `u64`                                                    | ≤ 2^53−1                                           |
| names           | `u8 count` × { `u8 slot`, `u8 length`, UTF-8 }           | slots ascending and in the descriptor; 1..24 bytes |
| turns           | `u32 count` × { varint tickDelta, `u8 n`, `Command[n]` } | `n` ≥ 1; ticks `< endTick`                         |
| checkpoints     | `u32 count` × { varint tickDelta, `u32 hash` }           | first is tick 0; ticks `≤ endTick`; gaps allowed   |
| endTick         | `u32`                                                    | ticks simulated                                    |
| result          | `u8`                                                     | see below                                          |
| winnerTeam      | `i8`                                                     | −1..7                                              |
| finalHash       | `u32`                                                    | state hash at `endTick`; **0 = not known**         |
| crc32           | `u32`                                                    | CRC-32 (IEEE) of every preceding byte              |

`result`: 0 unknown, 1 elimination, 2 control, 3 timeout, 4 unresolved, 5 abandoned, 6 desync,
7 time_limit, 8 relay_shutdown.

**Rules** such as fog of war (`rules.fog`, ADR-0033) travel in the descriptor ([WIRE.md](WIRE.md) §2.1), so a player
needs nothing else to rebuild the match. A descriptor without `fog` is invalid.

**Tick deltas** are unsigned LEB128 (minimal form, u32 range), from the previous entry of the same
list; the first is from tick 0. Every delta after the first is ≥ 1.

**Commands** must be canonical: a known kind, exact `bodyLen`, a non-empty unit list, `playerControl.mode`
0 or 1, and a zero `castPower` reserved byte. Move and attack `flags` and `castPower.slot` are stored as
they were relayed (the sim uses `flags` bit 1 for attack-move).

The whole file is at most 16 MiB uncompressed. A decoder rejects anything else, including trailing bytes,
so every accepted file re-encodes to identical bytes.

## Writers

- Keep only turns `< endTick` and checkpoints `≤ endTick`.
- `checkpoints` are the hashes the relay judged (ADR-0029); skip the ones it could not judge, except tick 0.
- Set `finalHash` to the agreed `matchResult.hash`, or 0 if there is none.
- Embed `map` only for maps that do not ship with the game.
