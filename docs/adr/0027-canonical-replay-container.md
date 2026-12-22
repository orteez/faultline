# ADR-0027: One canonical, self-describing replay container

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-SIM, WS-OPS
- **Related:** Amends [ADR-0014](0014-replays-snapshots-reconnect.md) §1;
  [ADR-0013](0013-versioning-and-release.md) §5, [ADR-0017](0017-anti-cheat-ranked-integrity.md),
  [ADR-0022](0022-property-based-and-fuzz-testing.md), [ADR-0026](0026-authoritative-match-descriptor.md),
  [ADR-0030](0030-relay-match-lifecycle.md), finding F2 in the [architecture review](../design/arch-review-v0.4.md)

## Context

ADR-0014 specifies a binary `.flr` file written by the relay. Three writers exist instead:

| Writer | Format | Missing |
| --- | --- | --- |
| `packages/devkit` `encodeFlr` | FLR1, marked provisional | map, leaders and disasters are placeholders |
| Browser client `serializeClientReplay` | `faultline-golden@1` JSON | map, leaders, teams, biome, `allowUnitlessTerraform` |
| Go relay `buildReplayJSON` | `faultline-golden@1` JSON | the above plus disasters; size hard-coded to 128×128; no checkpoints |

`faultline-golden@1` was designed for the golden corpus, which always runs on procedural maps with default leaders. It
cannot describe a real match. Replaying a Terra vs Mara match recorded on `sunlit-canyon` rebuilds a procedural map with
default leaders: the recorded tick-0 hash is `0xe15414de` and the replayed one is `0x225dd0fd`. Playback then shows a
plausible but wrong match, because the client compares neither checkpoints nor `versions` before playing.

The replay history, share links and seeking added in v0.4 all sit on this format. So will ranked re-simulation and
balance extraction (ADR-0018).

## Decision

**We will use one replay container, FLR version 2, for every recorded match. It embeds the `MatchDescriptor`
(ADR-0026), and a player must verify it before showing it. `faultline-golden@1` stays as a test-corpus format only.**

1. **Layout** (little-endian, gzip on top):

   ```
   "FLR2" | u16 formatVersion = 2
   u32 descriptorLength | descriptor (canonical JSON, ADR-0026)
   u64 startedAtUnixMs | u8 nameCount × { u8 slot, utf8 name ≤ 24 bytes }
   u32 turnCount  × { varint tickDelta, u8 count, commands… }     // empty turns elided
   u32 hashCount  × { varint tickDelta, u32 hash }                // always includes tick 0
   u32 endTick | u8 result | i8 winnerTeam | u32 finalHash | u32 crc32
   ```

   Commands use the wire encoding from `WIRE.md`. Checkpoints carry explicit ticks, because the relay may skip one it
   could not judge.
2. **One codec per language.** The TypeScript codec moves from devkit to `packages/protocol` and works on uncompressed
   bytes with no dependencies. Hosts apply gzip (`node:zlib` or `CompressionStream`). Go gets a mirror in
   `server/internal/protocol`, and golden vectors are shared both ways.
3. **Writers.** For online matches the relay file is authoritative, and its checkpoints are the hashes the relay judged
   (ADR-0029). The client writes the same format for local matches and for its IndexedDB history.
4. **Playback rules.** The player must:
   - refuse a version triple it cannot run, naming the version needed, until old sim builds are hosted (ADR-0013 §5);
   - resolve the map by id **and** hash, and refuse on a mismatch;
   - check the tick-0 hash before the first frame, and every later checkpoint during playback. On a mismatch it stops and
     says the replay is out of sync, with the tick.
5. **Maps.** A map that does not ship with the game is embedded as an optional FMAP section (starter maps are 12–27 KB).
6. **Existing files.** JSON replays saved by v0.2–v0.4 clients cannot be repaired, since the missing data was never
   recorded. The client labels them as unsupported and does not play them.

## Alternatives considered

1. **Extend `faultline-golden@1` JSON with the descriptor.** The smallest change. *Rejected because* it leaves a test
   format as a public file format, is several times larger than binary before gzip, and keeps three hand-written writers.
2. **Start each replay with an `FLS1` state snapshot instead of a descriptor.** *Rejected because* it ties every file to
   the snapshot layout, hides the leaders and map from tools, and prevents checking that the setup was legitimate.
3. **Client-written files as the source for online matches.** *Rejected* in ADR-0014 already: they can be forged.

## Consequences

**Positive**

- A file is either correct and provably so, or refused. It never plays the wrong match.
- `fl replay diff`, the ranked re-sim and share links consume the same artifact.

**Negative / costs**

- Players lose the replays they saved during v0.2–v0.4.
- Go gains a second binary writer to keep in step. The shared vectors and fuzzers (ADR-0022) cover it.
- Replays are no longer readable by eye. `fl replay` needs a `--json` dump.

## Verification

- Round-trip property and fuzz tests for both codecs, with the three ADR-0022 properties.
- For each starter map, record a bot match with non-default leaders and disasters on, then play it back. Every checkpoint
  matches on Chromium, Firefox and WebKit.
- A match played through the real relay yields a file whose `finalHash` a Node re-sim reproduces.
- Flipping one byte of the descriptor, map hash or a checkpoint makes playback refuse or stop at that tick.
- Size check: a 15-minute 1v1 file is ≤ 500 KB (roadmap v0.3 gate).

## Revisit when

- Old sim builds are hosted on the CDN and version-mismatched replays can load the matching worker.
- Live spectating moves to segmented files (ADR-0014 §5) and the container needs to be appendable.
