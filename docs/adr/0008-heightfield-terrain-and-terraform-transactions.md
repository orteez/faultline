# ADR-0008: Heightfield terrain, transactional terraform and incremental anti-wall-in connectivity

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0005](0005-ecs-data-layout.md), [ADR-0007](0007-rendering-threejs-webgpu.md), [ADR-0009](0009-hierarchical-pathfinding-flow-fields.md), [ADR-0012](0012-data-driven-content-effects.md)

## Context

Terrain is a core resource: Dozers raise/lower 3×3 areas, artillery cratering, leader
powers (Raise Ridge, Sinkhole, Tectonic Shift, Orbital Lance trench, Flood, Undermine) and
disasters (flood, quake, lava, meteors) edit from 9 to several thousand cells. The GDD
requires:

- 2 m cells, 8 height levels, terrain types (grass, forest, water, mud, bedrock, crystal).
- Edits are all-or-nothing; protected cells (bedrock, enemy anchor zones within 15 m of a
  hub/anchor turret) cannot change.
- **No full wall-in:** every base hub must keep a ground path to an enemy hub. The GDD's
  `allHubsConnected(world)` per edit is an O(map) flood fill (65k cells) — too slow for
  dozens of edits per second across 6 players.
- Cost scaling for deep cuts/high builds (1×, 1.5×, 2×, ...).
- Big edits must not spike the frame or the tick at the dramatic moment.
- Edit + local path invalidation < 2 ticks (prototype gate).

## Decision

**Grid and storage.** Maps up to 256×256 cells (512 m), chunks of 16×16 cells (32 m),
≤ 256 chunks. Per-cell SoA arrays inside the world arena (hashed, snapshotted):

```ts
height:    Uint8Array(W*H)   // 0..7
baseline:  Uint8Array(W*H)   // authored height, for cost scaling and "fresh dirt" tint
type:      Uint8Array(W*H)   // Grass|Forest|Water|Mud|Bedrock|Crystal|Lava|Ice
flags:     Uint8Array(W*H)   // RAMP, BRIDGE, ANCHOR_T0..T2 (zones by team), NO_EDIT_HUB
water:     Uint8Array(W*H)   // water surface level (0 = dry) for floods
timer:     Int32Array(W*H)   // tick at which a timed type reverts (flood→mud→grass, ice→water)
propHp:    Int32Array(W*H)   // HP for rocks/crystal/bridges (0 = none)
chunkEpoch: Uint32Array(256) // bumped on any change in the chunk; keys caches (ADR-0009)
```

≈ 13 B/cell → ~850 KB for the largest map.

**Walkability** per movement class (infantry, vehicle; air ignores terrain): a step
between 4-neighbors is passable iff `|Δh| = 0`, or `|Δh| = 1` and either cell has `RAMP`;
water passable (slow) unless deeper than 1 level above ground for vehicles; lava/forest
rules per class from content. Cost modifiers (mud 25%, water 40%) affect path cost, not
connectivity.

**Transactional edit** — check, stage, validate connectivity, commit or roll back:

```ts
function terraform(w: World, tx: EditTx): TxResult {
  // 1. Gate: protected cells → reject whole edit (no writes yet)
  for (c of tx.cells) if (w.type[c] === Bedrock || isAnchoredAgainst(w, c, tx.team)) return Reject.Protected;
  // 2. Cost: per cell Σ base × (2 + |newH − baseline|) / 2  → 1×, 1.5×, 2×, 2.5×…
  if (!canAfford(w, tx.slot, cost)) return Reject.Cost;
  // 3. Apply to world, journaling old values in a preallocated Int32Array (≤ 4,096 cells)
  journalAndApply(w, tx);
  // 4. Recompute region labels for touched chunks only; compare border signature
  if (connectivityMayHaveShrunk(w, touchedChunks) && !allHubsReachable(w.regionGraph)) {
    rollback(w, journal);  return Reject.WallIn;          // ground flashes red (event)
  }
  // 5. Commit: bump chunkEpoch, emit TerrainChanged{chunks}, deduct cost
  commit(w, touchedChunks);  return Ok;
}
```

**Incremental connectivity graph (anti-wall-in).**
- Inside each chunk, label connected **regions** of walkable cells (BFS over ≤ 256
  cells, < 20 µs). Region graph node = (chunk, regionId); edges join regions whose
  border cells are mutually walkable with a neighbor chunk. Typically ≤ 4 regions per
  chunk → ≤ ~1,000 nodes.
- Each chunk stores a **border signature**: for each of its 64 border cells, the region
  id (or none). After an edit we relabel only touched chunks (1–2 for a Dozer) and
  compare:
  - Signature unchanged or only *merged* regions (connectivity can only have grown) →
    accept immediately, O(touched cells).
  - Otherwise (a region split or a border cell became blocked) → BFS on the region graph
    from each hub's region and check it reaches at least one enemy hub region. ~1,000
    nodes: < 0.1 ms.
- The same region graph is the abstract graph for pathfinding (ADR-0009), so it is
  maintained once and reused.
- Checked for the **infantry** class (bedrock lanes guarantee at least one route).
  Vehicle-only blockages (Wildwood, deep water) are allowed because they are timed or
  counterable.

**Cost scaling.** `cost = base × (2 + depth) / 2` where `depth = |newHeight − baseline|`
after the edit, integer math (`idiv` rounding down). Base costs live in content.

**Who gets rejected vs repaired.**
- Player edits (Dozer, powers): whole edit rejected on wall-in; energy/Supply refunded;
  `EditRejected` event → red flash + sound.
- Disasters and telegraphed ultimates: validated at telegraph start; offending *chunks*
  are dropped from the edit in ascending chunk order until connectivity holds
  (deterministic), so the event still lands.

**Time-sliced big edits during the telegraph.** Any edit touching > 4 chunks must have
`telegraphTicks ≥ ceil(chunks / 8)` (validator-enforced; GDD warnings are 10–30 s =
200–600 ticks, ample). At telegraph start the sim creates a **staged transaction**:
- Each tick it computes new heights for up to **8 chunks** into a shadow buffer,
  relabels regions, and queues flow-field rebuilds (ADR-0009) against the staged epoch.
- Quotas are fixed counts per tick, **never wall-clock**, so every client does identical
  work on identical ticks.
- The `TerrainStaged{chunks, impactTick}` event lets the mesher worker pre-build meshes
  (ADR-0007), swapped in on impact.
- On the impact tick, commit = copy staged chunks into the live arrays (≤ 30 × 256 B
  memcpys) + epoch bump. Units' new flow fields are already warm.
- Staged validation re-runs against the live world at commit (cheap signature path); if
  intervening Dozer edits conflict, only conflicting chunks are re-validated.

## Alternatives considered

1. **Full-map BFS per edit (GDD draft).** *Rejected:* 65k-cell flood ≈ 0.5–1.5 ms per
   edit; 6 players × multiple Dozers + artillery craters → tens of ms per tick.
2. **Voxel/3D terrain or continuous heights.** *Rejected:* overhangs and tunnels
   complicate pathing and rendering; 8 discrete levels read clearly, match the GDD, and
   fit in a byte.
3. **No anti-wall-in; rely on design (bedrock lanes only).** *Rejected:* bedrock lanes
   can still be cut off at ramps; griefing ruins matches for new players.
4. **Dynamic connectivity data structures (Holm et al.).** *Rejected:* complex; region
   BFS on ~1k nodes is already sub-0.1 ms.
5. **Apply big edits instantly with async (wall-clock) background work.** *Rejected:*
   wall-clock slicing is nondeterministic; quota-per-tick is deterministic and the
   telegraph already gives hundreds of ticks.

## Consequences

**Positive**
- Typical Dozer edit validated in O(touched cells); worst case < 0.2 ms.
- One region graph serves anti-wall-in, pathfinding and AI reasoning.
- Disasters and ultimates land on time without frame or tick spikes.

**Negative / costs**
- Edits bigger than 4 chunks require a telegraph; instant big edits are not expressible
  (a deliberate design constraint).
- Staged transactions add a second code path that must be tested for conflicts.
- Repairing disasters by dropping chunks can make an event look "cut"; mitigated by map
  design (bedrock lanes) and telemetry on how often it happens.

## Verification

- Property test: 100k random edits on random maps; after each, region-graph reachability
  equals a reference full-map BFS (0 mismatches).
- Bench: Dozer edit (3×3) validate+commit p95 < 0.05 ms; worst-case split → region BFS
  < 0.2 ms; 30-chunk staged ultimate adds < 1 ms per tick during telegraph.
- Prototype gate: edit + local path invalidation visible to units in < 2 ticks.
- Snapshot test: staged transaction in flight survives snapshot/restore with identical
  hashes.
- Telemetry: rate of disaster chunk-drops < 5% of events per map.

## Revisit when

- Maps larger than 256×256 or more than 8 height levels are needed.
- Region counts per chunk exceed ~16 on real maps (consider 8×8 sub-regions).
- Playtests show players want instant large edits (would require budget renegotiation).
