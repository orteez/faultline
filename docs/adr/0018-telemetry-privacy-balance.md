# ADR-0018: Telemetry, privacy and balance data

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The GDD says "log every power use, edit and fight result from day one so tuning is based on data". The
experience pillars also need field performance data (ADR-0015) and funnel data (load → first match →
second match). We serve players in the EU and worldwide, often minors on portals, with guest accounts and no sign-up. Any
telemetry design has to be GDPR/ePrivacy-compliant, has to work without PII, and must not cost the frame budget.

The key observation: **every gameplay fact is already in the replay** (ADR-0014). Power uses, terraform edits and fight
outcomes can be derived exactly and offline from replays by re-sim, with zero client bandwidth and no bias from
dropped events.

## Decision

### 1. Two data sources, clear split

| Data | Source | Why |
|---|---|---|
| Gameplay and balance (powers, edits, fights, economy curves, win rates) | **Replays** → re-sim extractor (Node, same as ADR-0017 worker) | Exact, complete, versioned with the triple, no client cost |
| Client-only facts (frame time, tier, load timings, errors, funnel, settings usage, disconnect causes) | **Client telemetry** | Not in the sim |

The client sends gameplay events **only** for offline matches vs AI (no replay upload). Even then they are summarised per match,
not streamed.

### 2. Event schema (client telemetry)

Every event is `{ v: 1, t: "<type>", ts: unixMs, sid, iid, build, triple, tier, ...fields }`:
- `sid` is a random session id (per page load). `iid` is a random install id (IndexedDB), rotated every 90 days and
  **never joined to account id** in the telemetry store.

| Type | Fields | Sampling |
|---|---|---|
| `load` | `ttfbMs, shellMs, ttiMs, firstMatchReadyMs, bytes, cacheHit, renderer, swActive` | 100% |
| `match_start` / `match_end` | `mode, map, leaders[], durationTicks, result, aiDifficulty?, reconnects, inputDelayP50` | 100% |
| `perf` | per 30 s: `fpsP50, frameP95Ms, simTickP95Ms, entities, tier, tierChanges, longTasks, heapMB` | 100% of matches, 1 sample/30 s |
| `power_used` | `powerId, tick, ceBefore, targetsHit, cellsChanged` | offline-vs-AI only, summarised |
| `terraform` | `source (dozer/power/explosion/disaster), cells, rejectedReason?` | offline-vs-AI only, summarised |
| `fight_result` | `tick, durationTicks, armyValueA/B before/after, terrainAdvantage` | offline-vs-AI only (online ones come from replays) |
| `error` | `msg (scrubbed), stackHash, where (main/worker)` | 100%, dedup by stackHash per session |
| `funnel` | `step (menu/tutorial_start/tutorial_end/first_pvp/second_match)` | 100% |
| `setting` | `key, value` (only enums and booleans: tier, colorblind palette, UI scale, reduced motion) | on change |

The replay extractor emits the same `power_used / terraform / fight_result` schema into the warehouse with `matchId`,
so dashboards treat both sources the same way.

### 3. Transport, batching and cost

- Events are queued in memory and flushed every 30 s, at match end, and on `visibilitychange: hidden`, via
  `navigator.sendBeacon` to `POST /v1/t` (api → append-only object storage as NDJSON.gz, hourly into a warehouse such as
  DuckDB/BigQuery). Max batch 32 KB. Never sent during a match except the 30 s perf flush, which is ≤ 1 KB.
- Client cost: < 0.1 ms per event. The telemetry module is ≤ 4 KB gz and lazy-loaded after the first interaction.
- Server-side sampling knob (`/v1/config` returns `sampleRates`) lets us cut volume without a release.

### 4. Consent and privacy (GDPR/ePrivacy)

- **No PII is collected**: no names, emails, IP addresses stored (the IP is used for coarse country lookup at ingest and then
  dropped), no fingerprinting, no third-party analytics SDKs, and no ad identifiers.
- **Strictly necessary** (no consent needed): error reports and load/perf data needed to operate the service, kept for at most
  30 days, aggregated after that.
- **Analytics** (funnel, settings, offline gameplay summaries): opt-in in the EU/EEA/UK (determined by the country header), opt-out
  elsewhere. A consent prompt is shown once, as a non-blocking banner, after the first match (never before the first play).
  If the player ignores it, the default is "no" in opt-in regions.
- Portals: respect the host's consent signal if provided (e.g. the Poki/CrazyGames SDK flags). If none exists, fall back to the
  above.
- Children: no profiling and no behavioural targeting. Telemetry is aggregate-only.
- Data rights: "Delete my data" in settings deletes the account and replays' name mapping, and rotates `iid`. Raw telemetry
  is keyed only by `iid`/`sid`, so it is unlinkable after rotation. Retention: raw 90 days, aggregates indefinitely.
- Replays shown publicly contain display names only. Players can anonymise (ADR-0014).

### 5. Balance dashboards

Built from the replay-derived tables, partitioned by `CONTENT_VERSION` (so every patch is its own cohort) and rating bracket:
- Leader pick/win rate (by matchup, map, mode, bracket). The target band is 45–55% win rate.
- Power usage: casts per match, time to first use, CE spent, win-rate delta when used vs not, ultimate impact
  (army-value swing in 20 s).
- Terraform: edits per minute by source, rejection reasons (wall-in, anchor zone), terrain advantage in fights.
- Comeback: win rate vs building deficit, comeback-cap binding rate (ADR-0012).
- Disasters: outcome shift by event type, events vs match length.
- Pace: time to first fight (target ≤ 90 s), match length distribution (target median 12–15 min).
- Perf: frame p95 by GPU class and tier, sim tick p95 by entity count, load funnel.

## Alternatives considered

- **Streaming every gameplay event from clients (as the GDD implies):** Rejected. It is redundant with replays, biased by
  drop-off, costs bandwidth and CPU during matches, and is a larger privacy surface.
- **Third-party analytics (GA4, Amplitude, etc.):** Rejected. Consent complexity, script weight, data transfer issues and
  portal restrictions. Self-hosted ingestion is about 100 lines of Go.
- **Account-linked telemetry:** Rejected. It is not needed for balance or perf, and it raises the GDPR burden.

## Consequences

**Positive**
- Balance data is complete and exact for 100% of online matches, regardless of consent or client drop-off.
- Minimal privacy exposure. A clean story for portals and for parents.
- Telemetry can never cause a frame hitch or a desync (it is outside the sim and batched).

**Negative**
- The replay extraction pipeline is real infrastructure (it shares the resim workers with ADR-0017).
- Opt-in regions will have partial funnel data. We extrapolate with care.
- Offline-vs-AI gameplay is visible only from consenting players.

## Verification

- Schema tests: every emitted event validates against `packages/protocol/telemetry.ts` (versioned `v`). The Go ingest rejects
  unknown versions.
- Privacy test: CI grep plus a unit test asserting that payloads never contain keys `name|email|ip|account`. A DPIA document is
  completed before v0.4 Beta.
- Extractor parity: for 20 offline matches, client-summarised `power_used` counts equal replay-derived counts exactly.
- Perf: the telemetry module adds < 0.05 ms per frame on average (bench harness, ADR-0015).

## Revisit when

- We add monetisation or social features (purchase or friend data needs its own review).
- Portal partners require their analytics SDKs.
- A regulatory change (e.g. ePrivacy Regulation) alters the strictly-necessary boundary.
