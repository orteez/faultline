# ADR-0014: Replays, snapshots, reconnect and spectating

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Lockstep makes replays almost free: seed + ordered commands reproduce the match. The GDD asks for
a few-hundred-KB replays, a 30 s snapshot for reconnects, and replay checks for ranked integrity. The
brief adds shareable replay links, spectator mode and "resumable" as experience pillars. A 15-minute
match is 18,000 ticks.

## Decision

### 1. Replay file format (`.flr`, "Faultline Replay")

```
magic "FLR1" | u16 formatVersion
header (fixed little-endian binary):
  u16 SIM_VERSION | u16 PROTOCOL_VERSION | u32 CONTENT_VERSION
  u32 seed | u32 mapId | u32 mapHash | u8 mode | u8 eventsSetting (off/light/chaos)
  u8 playerCount × { u8 slot, u8 team, u16 leaderId, u8 faction, u8 colorIdx, utf8 name≤24, u32 accountIdHash }
  u16 hashInterval | u32 startTick | u64 startedAtUnixMs
body:
  turns:  varint tickDelta | u8 count | [u8 slot, cmd bytes…]   (empty turns are elided)
  hashes: every hashInterval → u32 (keeps verification and seeking cheap)
footer:
  u32 endTick | u8 result | u8 winnerMask | u32 finalHash | u32 crc32
gzip on top; served as application/octet-stream
```

- Typical size: about 1–3 commands/s per player → **150–400 KB raw, 60–150 KB gzipped** for a 1v1 15-minute match.
- `PLAYER_CONTROL` (AI takeover) commands are in the log, so AI-controlled stretches replay identically.
- The replay is written by the **relay** (the authoritative order) and uploaded to object storage at match end
  (ADR-0011). Clients also keep a local copy in IndexedDB (last 20 matches) for offline viewing.

### 2. Snapshots every 30 s

- Every 600 ticks the sim worker serializes the full state (typed arrays + PRNG states + pending timelines +
  pathing cache keys, *not* the flow fields themselves, which are rebuilt). Target size is ≤ 1.5 MB raw and ≤ 300 KB
  gzipped at the 400-entity cap. Serialization must take < 4 ms; it runs on a tick with no other spike, spread over 2 ticks if needed.
- Snapshot hash = state hash at that tick. It must equal the replay's hash for that tick.
- Clients keep the last 2 snapshots in memory. The relay asks one healthy client (round-robin) to upload a snapshot
  every 60 s to the relay's memory. This is used for reconnects and spectator joins, and only the hash is checked.
- *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* There is no upload. Clients keep their own snapshots, for local use only.

### 3. Reconnect = snapshot + fast-forward in the worker

```
1. Client reconnects (same ticket refresh via api) → HELLO{resume: matchId, slot}
2. Relay sends latest verified snapshot S(t0) + all turns t0..now, then live turns
3. Worker loads S(t0), runs ticks as fast as possible (no render, no interpolation) until caught up
4. Relay issues PLAYER_CONTROL{slot, HUMAN} once the client reports "caught up" (hash match at a hash tick)
```

*Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* Steps 2 and 3: the relay sends every turn from 0, and the worker builds tick 0 from the match descriptor and runs them.

*Amended 2026-12-24 by [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md).* After a socket drop without a reload,
the client keeps its sim, and the relay sends only the turns it missed.

- Fast-forward speed target: **≥ 30× real time** on mid-tier (a 1v1 sim tick ~1.5 ms avg), so 60 s behind
  catches up in < 2 s. A progress bar shows "Rejoining… 72%".
- The same path handles **page refresh**: the session token and `matchId` are in `sessionStorage`, so F5 resumes the match.
- The same path handles a **backgrounded tab** that fell far behind (if > 600 ticks behind, jump to the snapshot instead of
  stepping).

### 4. Shareable replay links

- `https://faultline.gg/r/<shortId>` (8-char base62 id mapped to `matchId` in Postgres). The page has Open Graph
  metadata (players, leaders, map, duration, result) and a server-rendered thumbnail (map minimap + leaders).
- Opening a link loads the shell, then the replay viewer, and lazy-loads the matching sim (ADR-0013). There is no account needed.
- Deep links: `?t=8m30s` seeks to a time; `?pov=2` sets the fog view to player slot 2 (or `all`).
- Seeking: when the replay opens, playback starts at once. A second worker re-sims ahead at max speed (≥ 30×, so about 30 s for a
  full 15-minute 1v1 on mid-tier) and keeps a snapshot every 30 s of game time. Seeking to an indexed time is < 300 ms (load the
  snapshot, then fast-forward ≤ 600 ticks). Seeking past the index shows "Preparing…" until the indexer reaches that time.
- Privacy: names in the replay are display names. Account ids are salted hashes (ADR-0018). Players can hide their
  name in shared replays (shown as "Player 1").

### 5. Spectator mode

- Spectators connect to the relay as read-only (`HELLO{role: spectator}`). They get turns **delayed by 2 minutes** in ranked
  (anti-ghosting), 30 s in casual, and 0 s in custom games if the host allows it.
- Join flow equals reconnect: the delayed snapshot + turns. Spectators are counted in the relay's fan-out budget (max 50 per
  match on one relay. Above that, broadcast via CDN-segmented replay chunks every 10 s, i.e. "HLS-style" replay streaming, post-1.0).
  - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* There is no snapshot in the join flow: turns from 0 up to the delayed position.
- Spectator UI: full vision toggle, per-player fog, production tabs, army value graph. All of it is derived from sim state locally.

## Alternatives considered

- **Video-recorded replays:** Rejected. Megabytes per minute, no free camera, no POV switching.
- **Snapshots only (no command log):** Rejected. 30 × 300 KB = 9 MB per match. It also cannot verify ranked actions.
- **Reconnect by asking a peer for full state on demand:** Rejected. It adds a peer-dependency stall and
  trust issues. The relay-held, hash-verified snapshot is neutral.
  - *Amended 2026-12-23 by [ADR-0034](0034-rebuild-online-resumes-from-tick-0.md).* A hash-verified snapshot is not neutral: altered state can pass the check.
- **Client-written replays as the source of truth:** Rejected. They are forgeable. The relay log is authoritative.

## Consequences

**Positive**
- Replays are tiny and cheap to store and serve. Links make matches shareable and support virality ("watch this flood play").
- Reconnect, refresh, spectating and seeking all share one code path (snapshot + fast-forward).
- The ranked resim (ADR-0017) consumes the same artifact.

**Negative**
- Replays from very old `SIM_VERSION`s depend on keeping old sim builds (ADR-0013).
- Snapshot serialization must be kept in sync with every new component. A test enforces round-trip equality.
- Uploading snapshots costs some client upstream (~300 KB/min from one client).

## Verification

- Round-trip test: `serialize(state) → deserialize → hash` equals the original for random states at 400 entities.
- Replay test: play 50 recorded AI-vs-AI matches from their `.flr` files. The final hash equals the footer hash on Chromium, Firefox and WebKit.
- Reconnect E2E (Playwright + relay): kill a client at minute 6 and reconnect. It is back in control in < 5 s and the
  hashes match.
- Size budget CI check: the median replay of the golden set is ≤ 150 KB gzipped, and snapshots are ≤ 300 KB gzipped.

## Revisit when

- Spectator demand goes above 50 per match (tournaments): build segmented replay streaming via CDN.
- Snapshot size grows above 500 KB gzipped, or serialization goes above 4 ms (consider delta snapshots).
- We add a campaign or save-game (single-player saves can reuse the snapshot format).
