# ADR-0031: Staged backend persistence — bounded memory now, Postgres with accounts

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-OPS
- **Related:** Stages [ADR-0011](0011-go-backend-services.md) (storage, matchmaking);
  [ADR-0013](0013-versioning-and-release.md), [ADR-0018](0018-telemetry-privacy-balance.md),
  [ADR-0028](0028-match-tickets-and-session-identity.md), [ADR-0030](0030-relay-match-lifecycle.md),
  finding F11 in the [architecture review](../design/arch-review-v0.4.md)

## Context

ADR-0011 is Accepted and describes Postgres, object storage, `goose` migrations, regional shards and at least two api
instances per region. The api that exists is one process. Lobbies, queues, desync reports and counters live in Go maps
under one mutex, and replays go to memory or to `API_DATA_DIR`. `go.mod` has a single dependency.

The simple version is a reasonable choice for a closed beta of about 500 players. The trouble is that nobody recorded it,
so the ADR and the code disagree, and the in-memory version was never given limits:

- Lobbies are never deleted. Matched queue entries are never deleted.
- A queued player who closes the tab stays in the queue and will be matched, so the opponent waits for nobody.
- Without `API_DATA_DIR`, every uploaded replay stays in memory until the process stops.
- There is no request rate limit, so one script can grow any of these.
- Desync reports, our most valuable diagnostic, keep the last 100 in memory and are lost on restart.

## Decision

**We will run one api instance with bounded in-memory state and disk-backed blobs through the v0.4 closed beta, and move
durable data to Postgres and object storage as the first task of v0.5, when accounts and ratings need it.**

| Data | Now (v0.4) | From v0.5 |
| --- | --- | --- |
| Lobbies, queue entries | memory, with expiry | memory, owned per partition through an advisory lock (ADR-0011) |
| Guest identity | stateless signed token | `accounts` table |
| Match results | append-only NDJSON file on disk | `matches` table |
| Replays, desync reports | files on disk with quota | object storage + index table |
| Ratings, moderation, ranked jobs | not built | Postgres |

1. **Expiry.** A lobby expires 10 minutes after its last activity, or when its match launches. A queue entry expires 10 s
   after its last poll (the client polls every 1.5 s). A matched entry is kept for 60 s, which is the ticket lifetime.
   One sweeper goroutine enforces this using the injected clock.
2. **Limits.** Maps have hard caps: 5,000 lobbies and 5,000 queue entries. At a cap the api returns 503 with
   `Retry-After` instead of evicting live players. The disk quota defaults to 10 GB, and the oldest casual replays are
   removed first.
3. **Rate limits.** A token bucket per client address on every `POST`, with a tighter one for guest creation. Proxy
   headers are used only when a trusted proxy is configured. Addresses stay in memory and are never logged (ADR-0018).
4. **`API_DATA_DIR` is required** unless `FAULTLINE_DEV_INSECURE=1` (ADR-0028).
5. **A seam for later.** Handlers use two small interfaces, `MatchStore` and `BlobStore`. One shared conformance suite
   runs against each implementation, so the Postgres version is tested by the same cases.
6. **One instance is enforced.** The api takes an exclusive lock on the data directory at start. A second instance fails
   loudly instead of splitting the queue in two.
7. **Restart.** Lobbies and queues are lost and clients re-queue on 404. Running matches continue, because the relay does
   not depend on the api (ADR-0028, ADR-0030).

ADR-0011 remains the target. This ADR sets when we get there and what must hold until then.

## Alternatives considered

1. **Build Postgres now.** *Rejected because* nothing in v0.4 reads durable relational data. It would delay F1–F9, which
   block online play.
2. **SQLite as the interim store.** Durable and simple. *Rejected because* the durable data today is write-once files.
   It would mean writing a schema and then migrating it one milestone later.
3. **Redis for queues and lobbies.** *Rejected because* it adds a service to solve a problem one process does not have.
   ADR-0011 reached the same conclusion.
4. **Leave it as is until v0.5.** *Rejected because* phantom queue entries hurt real players in the closed beta, and
   unbounded maps on a public endpoint are a denial-of-service risk.

## Consequences

**Positive**

- The documentation matches the code, with a dated plan for the rest.
- The beta runs on one small machine that can stay up for weeks.

**Negative / costs**

- An api restart drops waiting players, and an api outage stops new matches.
- One region and one instance until v0.5.
- Closed-beta guest progress is not carried over. Tell players before they join.

## Verification

- Tests with a fake clock: abandoned queue entries are never matched after 10 s; expired lobbies return 404.
- Load test: 100,000 lobby and queue requests leave the maps at or below their caps and heap within 20% of baseline after
  expiry.
- A second api process on the same data directory exits non-zero.
- `MatchStore` and `BlobStore` conformance suites run in CI for every implementation.
- v0.5 exit: the same suites pass against Postgres and object storage.

## Revisit when

- Work on accounts or ratings starts. The Postgres stage is then due, whatever the date.
- The closed beta passes 200 concurrent players, or needs a second region.
