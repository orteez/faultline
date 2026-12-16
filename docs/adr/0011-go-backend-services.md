# ADR-0011: Go backend services — relay, api, storage and deploy shape

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The GDD lists Go services for matchmaking, relay, replays and accounts. ADR-0010 makes the relay
the turn-ordering authority. The backend must be cheap at low player counts (pre-launch, a few
hundred concurrent users), scale horizontally to tens of thousands of concurrent users, and stay
operable by a small team. Players start as guests, with no sign-up required (pillar: "instant play").

The Go module is `github.com/orteez/faultline/server` (Go 1.24) with `cmd/relay`, `cmd/api` and
`internal/...`.

## Decision

### Services

| Service | Binary | Responsibilities | State |
|---|---|---|---|
| **relay** | `cmd/relay` | WebSocket lockstep relay (ADR-0010), turn clock, hash compare, AI-takeover commands, spectator fan-out, writes command log | In-memory per match; spills finished logs to object storage |
| **api** | `cmd/api` | Guest accounts and optional linking, matchmaking queues, match tickets, replay index/links, desync-report intake, telemetry intake (ADR-0018), ranked validation dispatch (ADR-0017) | Postgres + object storage |
| **resim worker** (v0.4+) | Node 22 container, not Go | Headless re-sim of ranked replays with the same TS `packages/sim` (ADR-0017) | Stateless; pulls jobs from a Postgres-backed queue |

Each Go service is **one static binary** (`CGO_ENABLED=0`) in a distroless container (< 25 MB image).
Config comes only from environment variables. `/healthz` and `/readyz` endpoints and a Prometheus
`/metrics` endpoint are standard. Logs are structured with `log/slog` and written as JSON to stdout.

Libraries are kept to a minimum: `net/http` (Go 1.22+ routing patterns), `github.com/coder/websocket`,
`github.com/jackc/pgx/v5`, and the S3-compatible SDK. There is no web framework and no ORM. SQL migrations use `goose` and are
embedded in the api binary.

### Matchmaking flow

```
client  ──POST /v1/guest──────────────▶ api   (returns signed guest token, 30-day refresh)
client  ──POST /v1/queue {mode, versions}▶ api (long-poll / SSE for match found)
api     ──picks relay shard by region + hash(matchId)──▶ issues ticket (JWT, 60 s TTL, Ed25519)
client  ──wss://relay-<region>/v1/match/<matchId> HELLO{ticket}──▶ relay
relay   ──verifies ticket offline with api public key (no DB hit)
```

- Queues are partitioned by `(mode, region, SIM_VERSION, PROTOCOL_VERSION, CONTENT_VERSION)`. Only
  identical triples are paired (ADR-0013).
- Rating uses Glicko-2 per mode. Unranked queues use rating too, with a wider window.
- Matchmaking runs as a single goroutine loop per queue partition inside api, ticking every 1 s. One api
  instance owns each partition through a Postgres advisory lock. This is enough to about 50k concurrent users. Beyond that,
  partitions get split across instances.

### Accounts

- **Guest first:** the first visit calls `POST /v1/guest`, which creates `account{id, kind:guest}` and returns a
  token stored in IndexedDB. There is no email and no PII (ADR-0018).
- Optional linking later (v0.4+): OAuth (Google, Discord, Apple) or email magic link. This upgrades the same
  account id, so guest progress is never lost.
- Display names are filtered (profanity list + Unicode confusables), and a report endpoint feeds a moderation queue.

### Storage

- **Postgres 16** (managed): accounts, ratings, matches, replay index, desync reports index, ranked
  flags, job queue (`FOR UPDATE SKIP LOCKED`). One primary plus a read replica. Daily PITR backups.
- **Object storage** (S3-compatible, e.g. R2 for zero egress): replay blobs
  `replays/<yyyy>/<mm>/<matchId>.flr` (immutable, gzip, ~200–500 KB), desync reports, snapshots for
  spectators. Lifecycle: casual replays 90 days, ranked replays 1 year, desync reports 30 days.
- Telemetry goes to a separate append-only store (ADR-0018). It is never written to the primary database.

### Deploy shape and regions

- Containers on a managed platform (Fly.io/Cloud Run-class). api runs autoscaled, stateless, at least 2 instances per region.
- Launch regions: `us-east`, `eu-west`, `ap-southeast`. Postgres lives only in `eu-west` at first (api in other regions
  goes through it with 50–150 ms latency on non-hot paths; matchmaking queue state lives in the region). Relays are in every region.
- The client measures RTT to each region's `/ping` at startup (3 probes, in parallel) and queues in the
  lowest-RTT region. 2v2/3v3 pick the region that minimises the worst player's RTT.

### Relay horizontal sharding by match id

- Relays are stateless apart from in-flight matches. A match lives on exactly one relay process for its whole life.
- api chooses the shard as `shard = rendezvousHash(matchId, healthyRelays[region])`. The ticket encodes the relay host.
  Reconnects resolve the same match through the ticket, so no lookup is needed.
- Capacity target: **≥ 1,000 concurrent matches per relay vCPU** (turns are tiny). Scale-out is triggered at 60% CPU
  or 2,500 matches per instance.
- Draining: on `SIGTERM` a relay stops taking new matches, lets current ones finish (max 25 min), then exits.
  Deploys are rolling with drain.

## Alternatives considered

- **Node.js for the relay (same language as the client):** Rejected. Go gives predictable GC pauses
  (< 1 ms), better per-core connection density, and single-binary deploys. The team already knows Go. Node is used
  only where we *need* the TS sim (resim worker).
- **Microservices per concern (separate matchmaking, accounts, replay services):** Rejected for now. Three
  deployables are enough until the team or load says otherwise. Package boundaries in `internal/` keep a later split cheap.
- **Kubernetes:** Rejected pre-launch. Its operational cost is too high for the team size. We revisit at more than 20 services or a multi-cloud need.
- **Storing replays in Postgres:** Rejected. Blobs bloat backups and vacuum. Object storage is cheaper and fronted by the CDN.
- **Redis for matchmaking queues:** Rejected at first. In-process queues plus a Postgres advisory lock are simpler. Revisit at
  multi-instance queue sharding.

## Consequences

**Positive**
- Cheap: about 3 small relay instances plus 2 api instances per region at launch. Replays are served from the CDN.
- Relay restarts and deploys never touch the database. Tickets are verified offline.
- A clear mapping from match to relay makes debugging easy (`matchId` appears in every log line).

**Negative**
- A single-region Postgres adds latency for account calls from far regions. This is acceptable because those calls are not on the match hot path.
- A relay crash loses its in-flight matches (ADR-0010). Mitigated by draining and by crash alarms.
- Two languages server-side (Go + Node resim worker).

## Verification

- `cd server && go test ./...` with race detector in CI; integration test starts api + relay +
  Postgres (testcontainers) and plays a scripted 2-client match end-to-end.
- Load test (k6 or a Go harness): one relay vCPU sustains 1,000 synthetic 1v1 matches, with turn broadcast p99 < 5 ms
  and no GC pause > 2 ms.
- SLOs: matchmaking API availability 99.9%; time-in-queue p50 < 30 s at ≥ 200 concurrent users per region;
  replay upload success > 99.9%.

## Revisit when

- Concurrent users exceed 50k, or a single queue partition becomes a bottleneck (split matchmaking out).
- Cross-region account latency hurts the UX (add regional read replicas or move to a distributed SQL database).
- More than 5 services exist, or there are dedicated ops staff (reconsider Kubernetes).
