# ADR-0013: Versioning, milestones and release channels

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Faultline ships as a web app that updates the moment we deploy. A lockstep game still has hard
compatibility needs. Two clients with different simulation code or content desync. A client with
an old protocol cannot talk to the relay. A replay recorded months ago must still play back
bit-exactly. We need one scheme that answers three questions: "what do players see?", "who can play
with whom?" and "can this replay run?".

## Decision

### 1. Game version: SemVer, 0.x until launch

The product version is `MAJOR.MINOR.PATCH`, held in the root `package.json` and shown in the main menu.
Before 1.0 a MINOR bump may break saves and replays, and we say so in the changelog.

| Version | Milestone | Exit gate (from GDD + brief) |
|---|---|---|
| **v0.1** | Prototype | Gray-box heightfield, Dozer raise/lower, flow fields. 300 units at 60 fps; edit + path invalidate < 2 ticks |
| **v0.2** | Vertical Slice | Vanguard, Terra + Rook, base pads, skirmish AI, 1 map, style target. A 12-min AI match testers want to replay |
| **v0.3** | Multiplayer Alpha | Relay, 1v1, Verdant, desync hashing, replays. 0 desyncs in 100 matches across Chromium/Firefox/WebKit |
| **v0.4** | Beta 1 | All 6 leaders, 2 maps, ranked 1v1, quality tiers, telemetry |
| **v0.5** | Beta 2 | 4 maps, 2v2 and 3v3, disasters complete, reconnect, spectators |
| **v0.6** | Beta 3 | Balance pass, PWA offline, accessibility complete, perf budgets green on all tiers |
| **v1.0** | Launch | Feature freeze since v0.6. All SLOs met for 4 weeks of open beta |

PATCH releases are bug fixes and balance changes. MINOR releases add features. After 1.0, MAJOR is used only for
breaking account or progression changes.

### 2. Compatibility integers

| Constant | Where | Bump when |
|---|---|---|
| `SIM_VERSION` (u16) | `packages/sim/src/version.ts` | **Any** change that can alter a state hash given the same seed and commands: sim code, fixed-point math, PRNG use, iteration order, pathing |
| `PROTOCOL_VERSION` (u16) | `packages/protocol/src/version.ts` and `server/internal/protocol/version.go` | Any wire format change (fields, message types, encoding), except as listed below |
| `CONTENT_VERSION` (u32) | generated hash (ADR-0012) | Automatically, whenever content data changes |

Together they form the **version triple**. Rules:
- Matchmaking, lobbies and custom-game invites pair only **identical triples**. The relay rejects a mismatched `HELLO`.
- Every replay header stores the triple (ADR-0014).
- A CI "determinism guard" replays 20 golden replays. If any hash changes and `SIM_VERSION` was not bumped, the build fails.
  If `SIM_VERSION` was bumped, the golden hashes are regenerated in the same PR.
- The triple is orthogonal to SemVer: a PATCH may bump CONTENT_VERSION, and a MINOR may bump none.
- *Amended 2026-12-25 by [ADR-0038](0038-tell-players-when-another-player-goes-silent.md), replacing two amendments of 2026-12-24. Case (d) added by [ADR-0039](0039-reconnect-on-a-new-path.md).*
  **`PROTOCOL_VERSION` separates peers that cannot work together. Every wire change bumps it, unless every mix of old and
  new peers still works as before.** Only these qualify, each with its own proof:
  - **(a) An optional URL parameter** that either side may leave out or ignore
    ([ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md)). *Proof:* `WIRE.md` documents it, and tests cover both mixes.
  - **(b) A codec fix that changes no byte,** such as a bounds check. *Proof:* every commit that touches the codec has the
    trailer `Wire-Format: unchanged`, and the vectors and their tests are untouched, so CI proves the bytes against the old
    vectors. They do not cover every malformed frame, so the reviewer checks the claim. The guard accepts this for
    `server/internal/protocol/protocol.go`, `control.go` and `control.ts`.
  - **(c) A new relay→client JSON type** that every client of this version ignores, and whose loss changes only what is
    displayed. *Proof:* a test that clients ignore unknown types, unchanged old vectors, and the trailer
    `Wire-Format: ignorable-message`, which the guard accepts for `control.go` and `control.ts`. The reviewer checks that
    only the display depends on it.
  - **(d) A second path for an endpoint that exists,** if a client never depends on it alone: it uses the old path until
    the new one has worked, and comes back to the old path when the new one stops working. An older relay may refuse the
    new path: that costs waiting, never the connection
    ([ADR-0039](0039-reconnect-on-a-new-path.md)). *Proof:* `WIRE.md` documents it, the handler and frames are the same on
    both paths, and tests cover a new client with a relay that serves only the old path, and an old client with a new relay.

### 3. Commits, changesets, tags

- **Conventional Commits** (`feat(sim):`, `fix(client):`, `perf(render):`, `content(leaders):`, `chore:`), enforced by a
  commitlint check on PR titles (squash-merge).
- **Changesets** for every package (`@faultline/sim`, `/content`, `/protocol`, `/fixed`, `client`). A PR that changes a
  package needs a changeset, or a `no-changeset` label for docs and tests only. Changesets assemble package `CHANGELOG.md`s.
- Release PRs are generated by the Changesets bot. Merging one tags `vX.Y.Z` on `main` and triggers deploy. Go server
  images are tagged with the same `vX.Y.Z` plus the commit sha.
- The player-facing **CHANGELOG policy**: root `CHANGELOG.md` with sections *New*, *Balance*, *Fixes* and *Known
  issues*, written for players and linked in-game ("What's new" after an update). Balance entries list exact
  numbers (old → new). Internal refactors are left out.

### 4. Release channels from immutable hashed assets

```
https://cdn.faultline.gg/build/<buildHash>/index-<hash>.js    // immutable, Cache-Control: max-age=31536000, immutable
https://cdn.faultline.gg/build/<buildHash>/sim-<SIM_VERSION>-<hash>.js
https://play.faultline.gg/                 → channel manifest "stable"   (no-cache, 60 s)
https://play.faultline.gg/beta/            → manifest "beta"
https://play.faultline.gg/nightly/         → manifest "nightly"  (main, every night, 02:00 UTC)
```

- `channel.json` = `{ version, buildHash, triple, minSupported: triple[] }`. The HTML shell is tiny and uncached. It reads the manifest and
  loads the hashed entry. Rolling back means pointing the manifest at the previous `buildHash`, which takes effect in seconds.
- The stable channel is promoted from beta after at least 48 h with no P0/P1 issues and with perf gates green.
- Each channel has **its own matchmaking pool** (its triples differ anyway). Nightly uses only bots and team testers.
- When a client sees a newer stable manifest (polled every 5 min while in menus, never in a match), it shows "Update ready —
  restarts in menu". Matches in progress always finish on their build.

### 5. Old sim builds for replays

- The client build bundles only the current sim. Every released `SIM_VERSION` stays on the CDN as
  `sim-<SIM_VERSION>-<hash>.js` (worker entry plus content snapshot for that triple), forever (each is about 150 KB gz).
- `sims.json` maps `SIM_VERSION → url`. The replay viewer lazy-loads the matching worker. The current UI
  renders it through the stable render-snapshot interface (a versioned `RENDER_SNAPSHOT_LAYOUT`; old layouts are adapted).
- If the render-snapshot layout breaks incompatibly, the old *client* build is linked instead (`/build/<buildHash>/`).

## Alternatives considered

- **CalVer (`2026.12.1`):** Rejected. It says nothing about compatibility, and players already understand "v0.x = beta".
- **A single version for everything:** Rejected. A typo fix in the UI would split matchmaking pools and invalidate replays.
- **Semantic-release (fully automated from commits):** Rejected. Changesets lets us batch and edit player-facing
  notes, and handles monorepo package versions better.
- **Recording replays as state snapshots (version-proof):** Rejected. Files would be 100× larger. See ADR-0014.

## Consequences

**Positive**
- An exact, machine-checkable answer to "can these two play?" and "can this replay run?".
- Instant rollback, and CDN caching is maximal because assets are immutable.
- Players get readable patch notes. Developers get package changelogs for free.

**Negative**
- The CDN keeps every sim build forever. The cost is negligible (< 10 MB/year).
- Discipline is needed to bump SIM_VERSION. The CI determinism guard enforces it.
- Content-only patches still split the pool briefly. The update prompt and the 5-min poll keep that window short.

## Verification

- CI job `determinism-guard`: golden replays + version-bump check (above).
- CI job `protocol-golden`: TS ↔ Go fixture round-trip, and PROTOCOL_VERSION equal in both languages.
- E2E: load a replay recorded with the previous `SIM_VERSION` in the current client. Final hash matches the stored hash.
- Release checklist: tag exists, changesets consumed, CHANGELOG has a player-facing entry, manifest rollback tested monthly.

## Revisit when

- We hit 1.0 (move to stricter SemVer for public APIs such as replay format and mod content).
- Pool fragmentation shows up in queue times (> 20% of queue time spent in mismatched-triple partitions).
- We ship native wrappers (Steam/desktop), which need their own update channel.
