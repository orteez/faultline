# ADR-0009: Hierarchical pathfinding — chunk portal graph plus cached per-chunk flow fields

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0005](0005-ecs-data-layout.md), [ADR-0008](0008-heightfield-terrain-and-terraform-transactions.md), [ADR-0015](0015-performance-budgets-quality-tiers.md)

## Context

Up to ~400 ground units on a 256×256-cell map whose walkability changes constantly
(Dozers, craters, floods, ridges, ice bridges, tunnels). Players issue group moves of
10–80 units to one point; the GDD wants "200 units heading to one point share a single
field". Constraints:

- Deterministic (runs in the sim, ADR-0003); zero allocations per tick.
- Pathing share of the 8 ms tick budget: **≤ 1.5 ms p95**, ≤ 3 ms worst case.
- A terrain edit must affect unit routing within 2 ticks; a 30-chunk ultimate must not
  spike a single tick.
- A full-map flow field is 65k cells: ~1.5–3 ms each in JS. Recomputing several per
  edit is unaffordable; caching whole-map fields keyed by destination is invalidated by
  *every* edit anywhere.

## Decision

**Two levels: an abstract portal graph for routes (HPA\*-style), and small flow fields per
(destination, chunk) computed lazily and cached by chunk epoch.**

**Level 1 — portal graph.** Built on the region graph of ADR-0008. For each pair of
adjacent chunks, each maximal run of mutually walkable border cells between two regions
is an **entrance**; its midpoint cell is a portal node. Intra-region edges connect all
portals of the same (chunk, region) with costs from a per-chunk Dijkstra (≤ 256 cells).
Graph size on the largest map: ~1,000–3,000 nodes. Maintained per movement class
(infantry, vehicle); air units skip pathing (straight steering).

A move command resolves to a **destination record** (`destId`, `Uint16` into a pool of
256): goal cell, movement class, goal region. Commands targeting the same goal cell and
class share one `destId` (refcounted). Route planning runs one reverse Dijkstra
on the portal graph from the goal (≤ 0.2 ms per destination), producing, for every
portal, the next portal toward the goal and its remaining distance; single-unit queries
that only need one route may use A\* instead. Units do not store paths: they store `destId`.

**Level 2 — per-chunk flow fields.** For a chunk on the route, the field's targets are:
the goal cells (if the goal is in this chunk) or the chunk's exit portal cells weighted by
their remaining portal-graph distance. Integration via Dijkstra-with-buckets over ≤ 256
cells, then an 8-direction field.

```ts
// one cached field ≈ 256 B dir + 512 B cost = 768 B
key = (destId, chunkId, movementClass, chunkEpoch[chunkId], routeEpoch[destId])
FlowCache: open-addressed table, 1,024 slots (~0.8 MB), LRU eviction by last-used tick
FieldDir:  Uint8Array(256)  // 0..7 direction, 8 = goal, 255 = unreachable
FieldCost: Uint16Array(256)
```

Units in a chunk look up `(theirDestId, theirChunk)`; 200 units crossing 6 chunks need 6
fields (4.6 KB), not 200 paths. Movement samples the field direction at the unit's cell,
blended with separation/avoidance from the spatial hash (ADR-0005) and bilinear smoothing
across neighbor cells to avoid 45° zigzags.

**Invalidation.** A committed terrain edit bumps `chunkEpoch` for touched chunks
(ADR-0008). If the chunk's border signature is unchanged, only fields in those chunks
are stale; if portals changed, the portal graph is patched locally (only those chunks'
entrances and intra-edges) and `routeEpoch` bumps for destinations whose route crosses
them (tracked via a per-chunk bitset of active destIds: 256 bits = 8 words per chunk).

**Time-sliced rebuild with deterministic quotas.**
- A rebuild queue holds stale `(destId, chunk)` pairs, ordered by (units currently
  waiting in that chunk desc, chunkId asc, destId asc) — fully deterministic.
- Each tick processes at most **`FIELD_QUOTA = 12` field builds** (12 × ~40 µs ≈ 0.5 ms)
  and **`ROUTE_QUOTA = 4` destination re-routes**. Quotas are counts, never wall-clock.
- **Units keep the old field until the new one is ready.** If an old field points into a
  now-impassable cell, the unit uses local steering toward the lowest-cost walkable
  neighbor of the old field and flags `stuck`; stuck units bump their field's priority.
- New move commands get their first field in the unit's current chunk on the same tick
  (jumps the queue, max 1 per destId per tick), so clicking always responds by the next
  tick.
- Staged edits (telegraphed disasters/ultimates) enqueue rebuilds against the staged
  epoch during the telegraph so fields are warm on impact (ADR-0008).

**Budgets (reference 2020 laptop, Node bench and in-browser worker):**

| Operation | Budget |
| --- | --- |
| Chunk field build (256 cells) | ≤ 50 µs p95 |
| Destination reverse Dijkstra on portal graph | ≤ 0.2 ms p95 |
| Portal graph patch per touched chunk | ≤ 30 µs |
| Pathing total per tick (400 units, 2 concurrent edits) | ≤ 1.5 ms p95, ≤ 3 ms max |
| Edit → affected units steering on new field | ≤ 2 ticks (Dozer), ≤ telegraph (ultimates) |
| Cache memory | ≤ 1 MB |

**Special links.** Vex tunnels, ice bridges and bridges are explicit portal-graph edges
(with endpoints) rather than cell walkability, so they appear and disappear by edge
insert/remove without relabeling chunks.

## Alternatives considered

1. **Per-unit A\* on the cell grid.** *Rejected:* 400 units × 65k-cell grid; group moves
   would compute dozens of near-identical paths; every edit invalidates paths globally.
2. **Whole-map flow field per destination.** *Rejected:* ~2 ms per build; any edit
   anywhere invalidates every field; memory 196 KB per destination.
3. **Navmesh (Recast-style) with funnel paths.** *Rejected:* navmesh rebuild after
   terrain edits is expensive and complex; grid-native terrain maps naturally to grid
   fields.
4. **Continuum crowds / full crowd sim.** *Rejected:* too costly in JS at 20 Hz; flow
   fields + separation give the needed look for an RTS.
5. **JPS (jump point search).** *Rejected:* fast on static uniform grids, but weighted
   costs (mud, water) and frequent edits erode its advantages.
6. **Rebuild fields off-thread in another worker.** *Rejected:* results would arrive on
   nondeterministic ticks; all path state must be produced by the sim on quota.

## Consequences

**Positive**
- Shared fields make large group moves cheap (cost scales with chunks crossed, not units).
- Edits invalidate only local data; spikes are flattened by quotas.
- Portal graph doubles as AI strategic map (expansion distances, choke detection).

**Negative / costs**
- Routes are near-optimal, not optimal (portal midpoints); acceptable for RTS.
- Units may briefly follow stale fields after edits (bounded by quota latency).
- More moving parts (graph patching, epochs, refcounted destinations) need strong tests.
- 256 concurrent destinations cap; oldest unreferenced records are recycled first.

## Verification

- Property test: on 1,000 random maps and edits, every unit given a reachable goal
  reaches it within `1.5 × optimal grid path length + 10` cells (sim run to completion).
- Determinism: pathing-heavy golden replays hash identically across Node and the three
  browsers (ADR-0003 CI).
- Bench `pnpm bench:sim -- path`: 400 units, 6 destinations, Orbital Lance trench across
  12 chunks + 4 Dozers editing → pathing p95 ≤ 1.5 ms, max ≤ 3 ms.
- Prototype gate (v0.1): 300 units at 60 fps; Dozer edit → units reroute within 2 ticks.
- Telemetry: % ticks where the rebuild queue is non-empty for > 40 ticks (target < 1%).

## Revisit when

- Pathing exceeds 20% of tick time in telemetry.
- Map size grows beyond 256×256 (consider 3-level hierarchy).
- Design adds many dynamic blockers (e.g. walls as units) that make field churn dominate.
