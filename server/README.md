# Faultline server

Go 1.24 module `github.com/orteez/faultline/server`. See ADR-0010 (netcode) and ADR-0011 (Go services).

```
cmd/relay            WebSocket lockstep relay (:8080, /ws?match=ID, /healthz, /readyz, /metrics)
cmd/api              HTTP API (:8081, /healthz, /readyz, /metrics, guests/lobbies/matchmaking/replays/desync)
internal/auth        HMAC-SHA256 guest tokens (api only) and Ed25519 match tickets
internal/api         HTTP API handlers, expiry, caps and rate limits
internal/store       MatchStore/BlobStore (memory and data dir), lock and conformance suite
internal/protocol    Go mirror of packages/protocol/WIRE.md (binary frames + JSON handshake)
internal/relay       Pure match-room logic (no sockets/goroutines, injectable Clock)
internal/wsserver    WebSocket transport around relay.Room (coder/websocket)
internal/replay      Match record and the replay writer interface
internal/delivery    Disk spool and retrying upload of results and replays
internal/env         Env config helpers + slog logger
```

## Develop

```sh
cd server
go vet ./...
go test -race ./...
FAULTLINE_DEV_INSECURE=1 go run ./cmd/relay           # LOG_FORMAT=text for human-readable logs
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
- **Checkpoints and desync (ADR-0029):** `HASH{tick: T}` is the state after `T` ticks, accepted while
  `T <= nextTurn`. A checkpoint is judged when every human-controlled slot has reported, or after 200 ticks.
  With a strict majority, outliers get `resumeState` and the AI holds their slot until they catch up; a second
  divergence keeps it with the AI. Without a majority (every 1v1) the match ends as `desync`.
- **Tick-0 gate:** turns start only when every human slot sent the same `HASH{tick: 0}`. A mismatch rejects
  everyone with `setup_mismatch` before any `TURN`.
- **Stall policy:** a player with no inbound traffic for more than 10 s is marked AI-controlled. The
  relay prepends a system `playerControl` command (`kind = 8`, `player = 0xFF`, `mode = 1`) into the
  next `TURN` before player commands, so all clients and replays switch on the exact same tick. The
  relay rejects any client-submitted `playerControl` command and ignores further commands from that
  player until `caughtUp` returns control (`mode = 0`) in-TURN. `TakeoverEvent` is kept for logging
  only; the legacy JSON `takeover` message is no longer broadcast. The hidden-tab case is covered
  because the relay clock never waits for anyone.
- **Snapshots and reconnect:** every 1200 ticks one human is asked for the next checkpoint. An upload is pending
  until its checkpoint is judged; the last four that agreed are kept. `hello.resume` needs the `resumeToken` from the
  last `welcome`; the reply is always `welcome`, `resumeState` (`data: null` without a snapshot), then the turns.
  `snapshotRejected` gets an older one. An AI-held slot returns on `caughtUp`, or on a `HASH`, that matches a
  checkpoint at most 100 ticks behind the live turn.
- **Lifecycle (ADR-0030):** `forming -> running -> ended`. A room is released after 60 s without starting; it ends
  as `result` (strict majority of connected humans sent the same `matchResult`), `unresolved` (10 s after the first
  report), `abandoned` (no human for 30 s), `desync`, `time_limit` (72,000 ticks) or `relay_shutdown`. `matchEnd` is
  sent, sockets close after 60 s.
- **Delivery:** the command log keeps every non-empty turn. At the end the result and replay are written to
  `RELAY_SPOOL_DIR`, then `POST /v1/matches/{id}/result` and `PUT /v1/replays/{id}` are retried with backoff until
  2xx or 409. The replay is `faultline-golden@1` JSON until the FLR2 codec replaces `replay.GoldenJSON`.
- **Tickets (ADR-0028):** a ticket seats one account in one slot, once, and carries the match descriptor. Spectators
  need a `spectate` ticket and are 30 s delayed. Without keys (`FAULTLINE_DEV_INSECURE=1`) anyone may join and the
  first joiner's `hello.descriptor` is used, or `/ws?match=ID&players=2|4|6` sizes a stand-in.
- **Metrics:** `GET /metrics` exposes rooms by state, endings by reason, sockets, turns, desyncs, rejected hashes,
  short checkpoints, spool depth and age, and upload failures.
- **Rate limits:** per-player token bucket (20 cmd/s sustained, burst 40), at most 16 commands per
  player per turn, `targetTick` at most 40 ticks ahead, body at most 512 B, binary frame at most
  64 KiB, text frame at most 4 MiB (for base64 `snapshotUpload`). A send queue overflow (stalled
  reader) drops that socket instead of blocking the turn loop.
- **Handshake:** see `packages/protocol/WIRE.md` section 2.

### Relay-defined JSON control messages (not in the deterministic stream)

| type | direction | fields | when |
|---|---|---|---|
| `start` | S→C | `startTick`, `players[]` | the tick-0 gate opened |
| `inputDelay` | S→C | `ticks` | adaptive delay hint changed |
| `desync` | S→C | `tick`, `hashes[{playerId,hash}]` | checkpoint mismatch |
| `quickPing` | C→S→all | `playerId`, `kind`, `x`, `y`, `tick` | tactical ping (`attack`/`defend`/`terraform`/`omw`/`danger`); relay overwrites `playerId` and `tick` |
| `snapshotRequest` | S→1C | `tick` | names a future checkpoint, round-robin among connected humans |
| `snapshotUpload` | C→S | `tick`, `hash`, `dataBase64` | reply to `snapshotRequest` (raw data ≤ 2 MiB) |

`resumeState`, `snapshotRejected`, `caughtUp`, `matchResult` and `matchEnd` are specified in WIRE.md section 2.3.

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
| `RELAY_TICKET_PUBLIC_KEYS` | _(unset)_ | comma-separated base64 Ed25519 public keys (two while rotating); **required** unless `FAULTLINE_DEV_INSECURE=1` |
| `RELAY_API_URL` | _(unset)_ | HTTP API base URL for result and replay upload |
| `FAULTLINE_SERVICE_TOKEN` | _(unset)_ | bearer token for those uploads; required with `RELAY_API_URL` |
| `RELAY_SPOOL_DIR` | _(unset)_ | where finished matches wait for the api; required with `RELAY_API_URL` (`/data/spool` in the image) |
| `RELAY_DRAIN_TIMEOUT` | `25m` | how long SIGTERM lets matches finish; the platform kill timeout must exceed it by 1 min |
| `RELAY_PLAYERS` | `2` | players per unverified match whose first joiner sends no descriptor |
| `RELAY_ORIGINS` | `*` | comma-separated allowed `Origin` host patterns; set this in production |
| `RELAY_SILENCE_TIMEOUT` | `10s` | AI takeover threshold |
| `RELAY_HASH_INTERVAL` | `50` | checkpoint interval (ticks) |
| `API_ADDR` | `:8081` | api listen address |
| `API_DATA_DIR` | _(unset)_ | api data directory; **required** unless `FAULTLINE_DEV_INSECURE=1` |
| `API_DISK_QUOTA_BYTES` | `10737418240` | quota for replays and desync reports |
| `API_TRUSTED_PROXIES` | _(unset)_ | comma-separated proxy addresses or CIDRs whose `X-Forwarded-For` is believed |
| `API_TOKEN_SECRET` | _(dev fallback, warns)_ | HMAC secret for guest tokens and match tickets |
| `API_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` |
| `RELAY_PUBLIC_URL` | `ws://localhost:8080/ws` | relay URL returned with tickets |
| `FAULTLINE_DEV_INSECURE` | _(unset)_ | `1` for local development: the api may run in memory, the relay without ticket keys or upload settings |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error` |
| `LOG_FORMAT` | `json` | `json`/`text` (stdout) |

The api drains HTTP requests for up to 10 s on SIGINT/SIGTERM. The relay drains matches: `/readyz` returns 503,
new rooms are refused, running ones continue up to `RELAY_DRAIN_TIMEOUT`, then end as `relay_shutdown`. It exits when
the spool is empty, or 30 s after the last room ends. A second signal skips the wait.

For local play run `FAULTLINE_DEV_INSECURE=1 go run ./cmd/relay`. For tickets, make a key pair with:

```sh
openssl genpkey -algorithm ed25519 -outform DER -out ticket.der
tail -c 32 ticket.der | base64                                                  # private seed, api only
openssl pkey -inform DER -in ticket.der -pubout -outform DER | tail -c 32 | base64   # RELAY_TICKET_PUBLIC_KEYS
```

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
