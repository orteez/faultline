# ADR-0005: ECS data layout — SoA typed arrays, bitset queries, deterministic ids and fixed system order

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0014](0014-replays-snapshots-reconnect.md)

## Context

The sim holds up to ~400 units (3v3 at pop 50/player, pop weighted per unit), plus
projectiles, buildings, turrets, control points, timed status zones and power entities:
peak ~3,000 live entities. Requirements:

- Deterministic iteration order, identical on every client, **and** identical after a
  snapshot restore (reconnect, ADR-0014), so order may not depend on allocation history
  that is not itself part of the hashed state.
- Cheap full-state hashing and snapshotting (one memcpy-like pass over typed arrays).
- Zero per-tick allocation (GC pauses in a worker still delay ticks).
- Fast copies into the render snapshot (ADR-0006).

The GDD names bitECS. We adopt its storage model but not the library: bitECS's query
caches use sparse sets whose dense order depends on add/remove history, and we need
control over id recycling and serialization.

## Decision

**In-house minimal ECS in `packages/sim/src/ecs/` with Structure-of-Arrays typed-array
components, bitset component masks, ascending-index iteration and a fixed system list.**

**Capacity and ids.** `MAX_ENTITIES = 8192` (power of two; ~3× peak). An entity handle
is a 32-bit int: low 13 bits = index, high bits = generation.

```ts
const INDEX_BITS = 13, INDEX_MASK = (1 << INDEX_BITS) - 1;
handle = (generation << INDEX_BITS) | index;   // generation: Uint16Array(8192), wraps at 2^16; handle < 2^29
isAlive(h) = generation[h & INDEX_MASK] === (h >>> INDEX_BITS) && alive bit set
```

Free indices go into a **FIFO ring buffer** (`Uint16Array(8192)` + head/tail ints).
FIFO maximizes time before an index is reused, so stale handles held by commands or AI
are caught by the generation check. The ring and its head/tail are part of `World` and
are hashed and snapshotted, so restored worlds allocate the same ids. Index 0 is reserved
as "null".

**Components = columns.** Each component is one or more typed arrays of length
`MAX_ENTITIES`, declared once in a schema:

```ts
export const Position = defineComponent({ x: Int32Array, y: Int32Array, z: Int32Array }); // Q16.16
export const Velocity = defineComponent({ x: Int32Array, y: Int32Array });
export const Health   = defineComponent({ hp: Int32Array, max: Int32Array });
export const Owner    = defineComponent({ slot: Uint8Array, team: Uint8Array });
export const UnitType = defineComponent({ id: Uint16Array });       // index into content table
export const PathAgent= defineComponent({ destId: Uint16Array, cls: Uint8Array, stuck: Uint8Array });
export const Status   = defineComponent({ slowUntil: Int32Array, stunUntil: Int32Array, /*...*/ });
```

All columns of all components are allocated from **one `ArrayBuffer` arena** at world
creation with 8-byte alignment. Hash = xxhash32 over the arena + terrain + RNG + tick.
Snapshot = copy of the arena. Expected arena size ~60 columns × 8192 × ~3 B avg ≈ 1.5 MB.
No component holds JS objects, strings or arrays; variable-length data (unit lists in a
squad, a power's affected cells) lives in fixed-capacity pools indexed by int handles.

**Membership and queries.** Each component has a bitset `Uint32Array(MAX_ENTITIES/32)`
(1 KB). A query is the AND of its component bitsets (minus `Not<>` sets), iterated with
`Math.clz32`/`ctz` over words, **always in ascending entity index**:

```ts
for (let w = 0; w < WORDS; w++) {
  let bits = posMask[w] & velMask[w] & ~deadMask[w];
  while (bits !== 0) {
    const t = bits & -bits; const e = (w << 5) | (31 - Math.clz32(t)); bits ^= t;
    movement(e);
  }
}
```

256 words per query per tick is trivially cheap and order is canonical by construction:
no cache invalidation, no history dependence.

**Structural changes are deferred.** Spawns and despawns requested during a system go to
a command buffer and are applied at the end of the phase in request order. Systems never
see a half-built entity; iteration is never mutated underneath.

**Fixed system order** (one array in `packages/sim/src/systems/index.ts`; changing it
bumps `SIM_VERSION`):

| # | Phase | Systems |
|---|---|---|
| 1 | Input | applyCommands (relay order), playerControl (AI takeover) |
| 2 | Economy | income, buildQueues, techTiers, leaderPoints |
| 3 | Powers & events | cooldowns, castPowers, disasterScheduler, telegraphs, effectsResolve |
| 4 | Terrain | terraformTxCommit, terrainTimers (floods/mud), connectivityUpdate (ADR-0008) |
| 5 | Pathing | flowFieldScheduler (time-sliced, ADR-0009), routePlanner |
| 6 | Movement | steering + separation (spatial hash), integrate, heightSnap |
| 7 | Combat | targeting, weapons, projectiles, damage, death |
| 8 | Status & vision | statusTick, fogOfWar (per team bitsets) |
| 9 | Rules | controlPoints, victory, statsCounters |
| 10 | Cleanup | flushDespawns, hash (every 50), renderSnapshot write |

**Spatial hash** for neighbor queries: 4 m buckets, rebuilt each tick in phase 6 by
counting sort over entity index (deterministic, allocation-free, `Int32Array` heads +
next links).

## Alternatives considered

1. **bitECS library.** *Rejected:* sparse-set dense order depends on add/remove history,
   its serialization does not cover our id allocator, and global state complicates
   running several worlds (validator pools, replay scrubbing) in one process.
2. **Array-of-Structs with JS objects (`class Unit {}`).** *Rejected:* allocation and
   GC, hidden-class churn, no memcpy snapshot, hashing requires field walking.
3. **Sparse-set queries with dense lists sorted each tick.** *Rejected:* sort costs
   O(n log n) per query per tick for ordering we get free from bitsets.
4. **Archetype ECS (Unity DOTS/flecs style).** *Rejected:* moving rows between archetype
   tables on add/remove makes order history-dependent and is overkill at 8k entities.
5. **LIFO free list.** *Rejected:* immediate index reuse turns stale-handle bugs into
   silent wrong-target bugs; FIFO + generation catches them.

## Consequences

**Positive**
- Canonical order: two worlds with identical arenas iterate identically, including
  after snapshot restore and in the Node ranked validator.
- Hash and snapshot are linear passes over one buffer (~1–2 ms for 2 MB).
- Zero allocations per tick in steady state; V8 keeps typed-array loads monomorphic.

**Negative / costs**
- Fixed capacity: exceeding 8,192 entities is a hard error (content validator and
  pop caps make it unreachable; projectile pool capped at 2,048).
- Memory for empty columns (~1.5 MB) is paid even in a 1v1.
- Systems are written as index loops over columns; less ergonomic than objects.
- Adding a column changes the arena layout → `SIM_VERSION` bump and snapshot format
  change.

## Verification

- Unit test: spawn/despawn random sequences with seed S; snapshot at tick 500; restore
  into a fresh world; continue both; hashes identical for 5,000 ticks.
- Stale-handle test: a command targeting a despawned + recycled entity is rejected.
- Bench (`pnpm bench:sim`): 3,000 entities, movement + separation + combat phases < 3 ms
  p95 in Node on the reference laptop; 0 bytes allocated per tick in steady state
  (`--trace-gc` shows no scavenges over 1,000 ticks).
- `check-sim-purity` forbids `for…of` over `Map`/`Set` in systems.

## Revisit when

- Peak live entities exceed 50% of `MAX_ENTITIES` in telemetry.
- Query iteration shows up > 10% of tick time (consider cached dense lists rebuilt only
  on structural change).
- A WASM sim is adopted.
