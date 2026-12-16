# Faultline server

Go 1.24 module `github.com/orteez/faultline/server`. See ADR-0010 (netcode) and ADR-0011 (Go services).

```
cmd/relay            WebSocket lockstep relay (:8080, /ws?match=ID, /healthz)
cmd/api              HTTP API stub (:8081, /healthz); matchmaking/guests/replays later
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
- **Stall policy:** a player with no inbound traffic for more than 10 s is marked AI-controlled. JSON
  `takeover{playerId, tick, reason}` is queued on every socket *before* `TURN tick`, so all clients
  switch on the same tick. The relay then ignores that player's commands. The hidden-tab case is covered
  because the relay clock never waits for anyone.
- **Rate limits:** per-player token bucket (20 cmd/s sustained, burst 40), at most 16 commands per
  player per turn, `targetTick` at most 40 ticks ahead, body at most 512 B, frame at most 64 KiB. A send
  queue overflow (stalled reader) drops that socket instead of blocking the turn loop.
- **Handshake:** `protocolVersion` must equal the relay's. `simVersion` and `contentVersion` must equal the
  first joiner's. A rejection sends `reject{reason}` and closes with `4000 + reason index`.

### Relay-defined JSON control messages (not in the deterministic stream)

| type | fields | when |
|---|---|---|
| `start` | `startTick`, `players[]` | all expected players joined |
| `inputDelay` | `ticks` | adaptive delay hint changed |
| `takeover` | `playerId`, `tick`, `reason` | silence > 10 s, sent before `TURN tick` |
| `desync` | `tick`, `hashes[{playerId,hash}]` | checkpoint mismatch |

## Configuration

| Env | Default | |
|---|---|---|
| `RELAY_ADDR` | `:8080` | listen address |
| `RELAY_PLAYERS` | `2` | players per match (match starts when full) |
| `RELAY_ORIGINS` | `*` | comma-separated allowed `Origin` host patterns; set this in production |
| `RELAY_SILENCE_TIMEOUT` | `10s` | AI takeover threshold |
| `RELAY_HASH_INTERVAL` | `50` | checkpoint interval (ticks) |
| `API_ADDR` | `:8081` | api listen address |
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
```

The image is multi-stage, builds a static binary (CGO off), and runs on `distroless/static-debian12:nonroot`.

## TODO

- Reconnect: keep the room for a grace period, and resume via snapshot plus fast-forward (ADR-0014). Today a room is freed once every socket has left.
- Hello `token` validation against the api (guest accounts).
- Command log persistence for replays, spectator fan-out, `/metrics`.
- Takeover/hand-back as an in-turn system command once WIRE.md defines one (see ADR-0010 section 4).
