# Faultline server

Go 1.24 module `github.com/orteez/faultline/server`. See ADR-0010 (netcode) and ADR-0011 (Go services).

```
cmd/relay            WebSocket lockstep relay (:8080, /ws?match=ID, /healthz, /readyz, /metrics)
cmd/api              HTTP API (:8081, /healthz, /readyz, /metrics, guests/lobbies/matchmaking/replays/desync)
internal/auth        HMAC-SHA256 guest tokens and match tickets (with optional maxPlayers)
internal/api         HTTP API handlers, expiry, caps and rate limits
internal/store       MatchStore/BlobStore (memory and data dir), lock and conformance suite
internal/protocol    Go mirror of packages/protocol/WIRE.md (binary frames + JSON handshake)
internal/relay       Pure match-room logic (no sockets/goroutines, injectable Clock)
internal/wsserver    WebSocket transport around relay.Room (coder/websocket)
internal/env         Env config helpers + slog logger
```

## Develop

```sh
cd server
go vet ./...
go test -race ./...
go run ./cmd/relay           # LOG_FORMAT=text for human-readable logs
curl localhost:8080/healthz
FAULTLINE_DEV_INSECURE=1 go run ./cmd/api       # in memory, nothing is kept
API_DATA_DIR=/tmp/faultline go run ./cmd/api    # persisted
```

`github.com/coder/websocket` is pinned to v1.8.14: v1.8.16 requires Go 1.26.

## Relay model (server-ordered lockstep)

- The relay owns the match clock. Every 50 ms (20 Hz) it emits exactly one `TURN` (possibly empty).
  Clients simulate tick `T` only after receiving `TURN T`.
- `SUBMIT{targetTick}` is scheduled into turn `max(targetTick, nextUnsentTurn)`. Late commands are
  re-stamped, never dropped. Within a turn the order is arrival order, and the relay overwrites each
  command's `player` byte with the authenticated slot.
- **Adaptive input delay:** a smoothed RTT (`srtt + 2*rttvar`, from relay PING/PONG every 1 s) of the
  worst human player gives `ceil(rtt / 50 ms) + 1` ticks, clamped to `[3, 12]`. It rises at once and
  falls by at most 1 tick per 5 s. It is sent as a JSON `inputDelay` hint and is advisory only.
- **Desync detection:** clients send `HASH` every `hashIntervalTicks` (50). When every human player has
  reported, or after a 200-tick window with whatever arrived, hashes are compared. On a mismatch the relay
  broadcasts JSON `desync{tick, hashes[]}` and logs it.
- **Stall policy:** a player with no inbound traffic for more than 10 s is marked AI-controlled. The
  relay prepends a system `playerControl` command (`kind = 8`, `player = 0xFF`, `mode = 1`) into the
  next `TURN` before player commands, so all clients and replays switch on the exact same tick. The
  relay rejects any client-submitted `playerControl` command and ignores further commands from that
  player until `caughtUp` returns control (`mode = 0`) in-TURN. `TakeoverEvent` is kept for logging
  only; the legacy JSON `takeover` message is no longer broadcast. The hidden-tab case is covered
  because the relay clock never waits for anyone.
- **Snapshots & reconnect (ADR-0014):** the room keeps a bounded ring buffer of emitted turns
  (`MaxHistoryTurns`, default 24000) and requests a snapshot every `SnapshotInterval` turns (default
  1200) round-robin from one connected human player via `snapshotRequest`. Accepted `snapshotUpload`
  payloads (up to 2 MiB raw; validated against pending/judged checkpoint hashes at that tick) are
  cached for reconnect. When a player reconnects with `hello.resume = true`, the relay replies with
  `welcome` (`startTick` set to the snapshot tick, or 0 without a snapshot), optional `resumeSnapshot`,
  and contiguous buffered `TURN` frames up to the live stream. Sending `caughtUp` refreshes liveness
  and hands AI-controlled slots back to human via an in-TURN `playerControl` command (`mode = 0`).
  Empty matches stay alive for `EmptyGracePeriod` (default 30 s) before cleanup.
- **Multi-mode tickets (1v1 / 2v2 / 3v3):** `internal/api` maps `mode` to required players (`"1v1" → 2`, `"2v2" → 4`, `"3v3" → 6`, default `2`) for lobby defaults when `maxPlayers` is omitted and for quick-play matchmaking queues (`handleEnqueue` waits until `len(queued) + 1 >= needed`, then atomically pops `needed - 1` waiters and creates one match). Match tickets carry optional `maxPlayers` via `auth.Signer.SignMatchTicketWithPlayers` (`0` = unspecified for backward compatibility); `cmd/relay` passes `claims.MaxPlayers` via `wsserver.Options.MatchPlayersVerifier` so new rooms automatically size to 2/4/6 players. When unverified (no verifier configured), `/ws?match=ID&players=2|4|6` selects the room size on creation.
- **Spectator mode (ADR-0014 §5):** read-only clients connect with `hello.role = "spectator"` to an existing started match (rejected with `match_not_found` if missing/unstarted or `match_full` when `MaxSpectators`, default `50`, is reached). Spectators receive `welcome` (`playerId = 0xFE`), optional delayed `resumeSnapshot`, historical turns up to `cutoff = max(0, nextTurn - delayTicks)`, and matured delayed `TURN` frames (`Turn.Tick - delayTicks`) as the match advances. `SpectatorDelayTicks` defaults to `600` (30 s at 20 Hz); pass `< 0` for `0` ticks delay. Spectators are strictly read-only (binary `Submit`/`Hash` and JSON control messages are ignored), never trigger AI takeover, and do not affect the empty-match grace timer.
- **Metrics & authoritative replay upload:** `cmd/relay` exposes Prometheus text metrics at `GET /metrics` (`faultline_relay_matches_active`, `faultline_relay_players_connected`, `faultline_relay_spectators_connected`, `faultline_relay_turns_broadcast_total`, `faultline_relay_desyncs_total`). When `RELAY_API_URL` is set, `wsserver.Options.OnMatchEnd` builds a `faultline-golden@1` JSON replay once per started match with non-empty turns on shutdown and asynchronously `PUT`s it to `${RELAY_API_URL}/v1/replays/${matchID}` (5 s timeout).
- **Rate limits:** per-player token bucket (20 cmd/s sustained, burst 40), at most 16 commands per
  player per turn, `targetTick` at most 40 ticks ahead, body at most 512 B, binary frame at most
  64 KiB, text frame at most 4 MiB (for base64 `snapshotUpload`). A send queue overflow (stalled
  reader) drops that socket instead of blocking the turn loop.
- **Handshake (`PROTOCOL_VERSION = 2`):** `protocolVersion` must equal the relay's. `simVersion` and
  `contentVersion` must equal the first joiner's. When `wsserver.Options.TokenVerifier` is configured,
  `hello.token` is checked before `Join`/`Rejoin` (returning `playerSlot >= 0` also pins resumed
  connections to that slot). A rejection sends `reject{reason}` and closes with `4000 + reason index`.

### Relay-defined JSON control messages (not in the deterministic stream)

| type | direction | fields | when |
|---|---|---|---|
| `start` | S→C | `startTick`, `players[]` | all expected players joined |
| `inputDelay` | S→C | `ticks` | adaptive delay hint changed |
| `desync` | S→C | `tick`, `hashes[{playerId,hash}]` | checkpoint mismatch |
| `quickPing` | C→S→all | `playerId`, `kind`, `x`, `y`, `tick` | tactical ping (`attack`/`defend`/`terraform`/`omw`/`danger`); relay overwrites `playerId` and `tick` |
| `snapshotRequest` | S→1C | `tick` | every `SnapshotInterval` turns, round-robin among connected humans |
| `snapshotUpload` | C→S | `tick`, `hash`, `dataBase64` | reply to `snapshotRequest` (raw data ≤ 2 MiB) |
| `resumeSnapshot` | S→1C | `tick`, `hash`, `dataBase64`, `currentTurn` | sent after `welcome` on `resume` when a snapshot is cached |
| `caughtUp` | C→S | `tick`, `hash` | reconnecting client caught up; hands AI slot back in-TURN |

## API persistence and limits (ADR-0031)

The api is **one instance**. It locks `API_DATA_DIR` at start, so a second process on the same directory exits
non-zero. Lobbies and queues are in memory: a restart drops them and `GET /v1/queue/{id}` returns 404, after which
the client queues again.

| State | Limit |
|---|---|
| Lobby | expires 10 min after the last create, read or join; 60 s after it fills |
| Queued entry | expires 10 s after its last poll |
| Matched entry | kept 60 s |
| Lobbies, queue entries | 5,000 each, then `503` + `Retry-After` |
| `POST` per client address | 2/s, burst 20, then `429` + `Retry-After` |
| `POST /v1/guests` per client address | 1 per 5 s, burst 10 |
| `mapId`, `mode` | 64 bytes |
| Stored blobs | `API_DISK_QUOTA_BYTES` (256 MiB without a data dir), each charged its size + 4 KiB |

When the quota is full the oldest replays go first. Desync reports are limited to a tenth of the quota and are
otherwise removed only when no replay is left. A blob that cannot fit gets `507`.

Addresses are held in memory for rate limiting and are never logged (ADR-0018). IPv6 clients are grouped by /64.
`X-Forwarded-For` is read only from peers in `API_TRUSTED_PROXIES`; behind a load balancer, set it, or every player
shares one bucket.

Data directory:

```
<id>.bin, <id>.ct    replays and their content types
desync/              desync reports
matches.ndjson       one line per launched match (and later per result); not counted against the quota
.lock                single-instance lock (flock; Linux and macOS)
```

`internal/store/storetest` is the conformance suite for `MatchStore` and `BlobStore`. Every implementation runs it,
including the Postgres and object storage ones planned for v0.5.

## Configuration

| Env | Default | |
|---|---|---|
| `RELAY_ADDR` | `:8080` | listen address |
| `RELAY_PLAYERS` | `2` | players per match (match starts when full) |
| `RELAY_ORIGINS` | `*` | comma-separated allowed `Origin` host patterns; set this in production |
| `RELAY_SILENCE_TIMEOUT` | `10s` | AI takeover threshold |
| `RELAY_HASH_INTERVAL` | `50` | checkpoint interval (ticks) |
| `RELAY_TOKEN_SECRET` | _(unset)_ | HMAC secret enabling signed match ticket verification and `maxPlayers` sizing |
| `RELAY_API_URL` | _(unset)_ | HTTP API base URL for `PUT /v1/replays/{matchId}` authoritative replay upload on match end |
| `API_ADDR` | `:8081` | api listen address |
| `API_DATA_DIR` | _(unset)_ | api data directory; **required** unless `FAULTLINE_DEV_INSECURE=1` |
| `API_DISK_QUOTA_BYTES` | `10737418240` | quota for replays and desync reports |
| `API_TRUSTED_PROXIES` | _(unset)_ | comma-separated proxy addresses or CIDRs whose `X-Forwarded-For` is believed |
| `API_TOKEN_SECRET` | _(dev fallback, warns)_ | HMAC secret for guest tokens and match tickets |
| `API_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` |
| `RELAY_PUBLIC_URL` | `ws://localhost:8080/ws` | relay URL returned with tickets |
| `FAULTLINE_DEV_INSECURE` | _(unset)_ | `1` lets the api run in memory for local development |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error` |
| `LOG_FORMAT` | `json` | `json`/`text` (stdout) |

SIGINT/SIGTERM shut down gracefully: clients get close code 1001 (going away), and the HTTP server drains for up to 10 s.

## Golden vectors

`internal/protocol/testdata/golden.json` holds hex frames plus decoded values for every message type and
command kind, including the worked example from WIRE.md. The TS tests in `packages/protocol` should load
the same file. To regenerate after an intended wire change (which must also bump `PROTOCOL_VERSION`):

```sh
go test ./internal/protocol -run TestGoldenVectors -update
```

## Docker

```sh
docker build -t faultline-relay server/
docker build -t faultline-api --build-arg CMD=api server/
docker run -p 8081:8081 -e API_DATA_DIR=/data -e API_TOKEN_SECRET=... -v faultline-api:/data faultline-api
```

The image is multi-stage, builds a static binary (CGO off), and runs on `distroless/static-debian12:nonroot`.

## TODO

- CDN-segmented replay streaming for > 50 spectators per match (post-1.0, ADR-0014 §5).
