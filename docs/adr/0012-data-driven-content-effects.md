# ADR-0012: Data-driven content and effect primitives

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The GDD requires that "adding a seventh leader is a content task, not new code" and that disasters
are "built like leader powers". There are six leaders (each with a passive, 3 powers and an ultimate), 2 factions × 9 unit
roles, 8 building types, and 5 disaster types. Balance is iterated weekly in Beta from telemetry and
replays (ADR-0018). Content drives the deterministic sim, so every content change can cause desyncs
unless it is versioned.

The GDD has two problems:
1. **Naming collision.** "Power" is a resource (tech tier/pop), powers have a "Power-energy" cost, and
   leaders earn "leader points". Players and code would confuse them.
2. **Double comeback stacking.** The trailing player earns Leader Points 25% faster *and* disasters lean
   toward the winner's forward positions. Together they can feel like rubber-banding in ranked.

## Decision

### 1. Content is typed TypeScript data in `packages/content`

```
packages/content/src/
  schema.ts            // types + runtime validator (no deps)
  effects.ts           // Effect union
  leaders/terra.ts …   // one file per leader: passive, powers[3], ultimate
  units/vanguard.ts, units/verdant.ts
  buildings.ts
  disasters/*.ts       // per disaster type; map pools live with maps
  tuning.ts            // global knobs (comeback, economy rates, costs-per-level)
  index.ts             // exports frozen ContentDB + CONTENT_VERSION
```

Content is plain `as const satisfies` objects (TS 5). There are no classes and no functions in data, so the data stays
serializable and hashable. All numbers that the sim reads are **integers**: ticks (20/s), cells (2 m),
fixed-point Q16.16 for fractions (`fx(0.4)` is a build-time helper that turns into an int literal).

### 2. Effect primitives (the closed set)

```ts
type Shape = { kind: "circle"; r: Cells } | { kind: "line"; len: Cells; width: Cells }
           | { kind: "rect"; w: Cells; h: Cells } | { kind: "zone" /* map-defined region */ };

type Effect =
  | { kind: "terraform";  shape: Shape; delta: -2|-1|1|2; mode?: "add"|"setLevel"|"ramp" }
  | { kind: "setTerrain"; shape: Shape; type: TerrainType; ticks?: Ticks /* revert after */ }
  | { kind: "damage";     shape: Shape; amount: int; vs?: Partial<Record<ArmorClass, Fx>>;
                          ticks?: Ticks /* DoT duration */; crater?: boolean }
  | { kind: "status";     shape: Shape; status: StatusId; ticks: Ticks; magnitude?: Fx;
                          filter?: TargetFilter }
  | { kind: "spawn";      unit: UnitId; count: int; at: "target"|"caster"; ticks?: Ticks };

interface Telegraph { ticks: Ticks; visual: TelegraphVfxId; audio?: SfxId; revealToAll: true }

interface PowerDef {
  id: PowerId; leader: LeaderId; slot: 1|2|3|"ultimate";
  unlockLP: int; upgradeLP?: int[]; cooldownTicks: Ticks; ceCost: int;   // Command Energy
  targeting: "point"|"line"|"unit"|"self"|"global"; range?: Cells;
  telegraph?: Telegraph;  effects: Effect[]; timeline?: { atTick: Ticks; effects: Effect[] }[];
}
```

- Disasters are `DisasterDef { warningTicks, telegraph, effects, timeline, durationTicks, weight,
  biomes }`, using the same executor.
- Every terraform effect goes through the sim's transactional terraform (bedrock, anchor zones, hub radius,
  connectivity graph). Content cannot bypass the guardrails.
- Passives are `{ modifiers: Modifier[] }`, where `Modifier` is `{ stat, op: "mul"|"add", value: Fx, filter }`.
  Special mechanics (burrow, swim, tunnel) are **named sim capabilities** that content *references*
  (`capabilities: ["burrow"]`). Adding a capability is code. Using it is content.
- Rule: a new leader built only from existing primitives and capabilities needs **zero changes** outside `packages/content`
  and assets.

### 3. Validation at build time

`pnpm --filter @faultline/content validate` runs in `pnpm test` and `pnpm build`. It fails on:
- unknown ids or dangling references (unit, status, VFX, SFX, capability);
- non-integer numbers where ticks/cells/costs are expected, or out-of-range values (radius ≤ 40 cells,
  cooldown ≥ 100 ticks, terraform delta in ±2);
- ultimates without a telegraph of ≥ 60 ticks (3 s, a GDD rule);
- terrain powers without a listed counter (`counters: PowerId[] | UnitId[]`, a GDD design rule);
- disaster definitions whose shape can reach within 10 cells (20 m) of a main hub slot.

The same validator runs at runtime in dev builds and on the resim worker, to check mod/custom-content
loading later.

### 4. CONTENT_VERSION

`CONTENT_VERSION` is a **u32 xxhash32** of the canonical JSON (sorted keys, ints only) of the full
ContentDB. It is generated at build into `packages/content/src/version.gen.ts`. It is part of the version triple
(ADR-0013): matchmaking pairs only identical hashes, and replays store it. A content diff in a PR
prints the old and new hash and a human-readable balance diff (generated `content-diff.md` in CI artifacts).

### 5. Naming fix

| Concept | Name in UI and code | Notes |
|---|---|---|
| Main currency | **Supply** | unchanged |
| Tier/pop resource | **Power** | from Reactors; unchanged |
| Cost of using a leader power | **Command Energy (CE)** | was "Power-energy". Max 100, regen from content `tuning.ce` |
| Unlock/upgrade currency | **Leader Points (LP)** | unchanged |

Code identifiers follow the same naming: `ceCost`, `ceMax`, `lpRate`. Lint (a Biome custom rule or grep test) forbids
`energy` as an identifier in `packages/sim` and `packages/content`.

### 6. Comeback tuning knobs with a ranked cap

```ts
export const tuning = {
  comeback: {
    lpBonusPerBuildingDeficit: fx(0.05),   // +5% LP rate per building behind
    lpBonusMax: fx(0.25),                  // GDD's 25%
    disasterForwardBias: fx(0.15),          // weight toward leader's forward positions
    combinedCap: { casual: fx(0.35), ranked: fx(0.20) },
  },
} as const;
```

The sim computes an effective comeback score `lpBonus + disasterForwardBias × biasActive` and clamps it to
`combinedCap[queueKind]`. When the cap binds, the LP bonus is reduced first. Disaster bias is still never allowed near the main base.
All values are content, so tuning them is a content-only release (bumps CONTENT_VERSION, not SIM_VERSION).

## Alternatives considered

- **JSON/YAML files:** Rejected. We would lose type-checking, autocompletion and `satisfies`, and need a separate schema
  language. TS data compiles to the same plain objects.
- **Scripting (Lua/JS callbacks per power):** Rejected. Arbitrary code would be a determinism hazard. It is also hard to
  validate, hard to hash, and invites one-off mechanics that break balance tooling.
- **ECS components configured in code per leader:** Rejected. It breaks the "seventh leader is a content task" goal.
- **Hash of the git commit as CONTENT_VERSION:** Rejected. Unrelated commits would split matchmaking pools.

## Consequences

**Positive**
- Designers ship balance patches without touching sim code. The validator catches whole classes of bugs.
- Content hashing makes "which numbers was this match played with?" exact for every replay.
- Mod/custom-game support later is a matter of loading validated data.

**Negative**
- Some leader ideas will need a new primitive or capability. That is a code change and a SIM_VERSION bump.
- Two-phase timelines (telegraph → effects) add executor complexity in the sim.
- Every content tweak splits the matchmaking pool until clients refresh (ADR-0013 handles this with forced reload).

## Verification

- Unit tests: each primitive applied to a fixture world produces a golden state hash.
- "Seventh leader" test: a fixture leader defined only in a test content file runs a scripted match with no
  sim code changes.
- CI fails if `CONTENT_VERSION` changes without a changeset entry tagged `content`.
- The naming lint test finds no "Power-energy"/`energy` identifiers. The UI copy audit runs in the i18n string table.
- Ranked replays (ADR-0018 dashboards): matches where the comeback cap bound, with a win-rate swing of < 5 pp vs
  uncapped casual matches at similar deficits.

## Revisit when

- More than 2 new primitives are requested in one beta cycle (the primitive set is too narrow).
- We open user-made content or mods (we will need sandboxed loading and signed content packs).
- Comeback telemetry shows trailing-player win rate above 45% or below 20% at a 3+ building deficit.
