# ADR-0033: Deterministic team visibility for fog of war

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-SIM, WS-REN, WS-CON, WS-AI
- **Related:** [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0005](0005-ecs-data-layout.md) (phase 8),
  [ADR-0006](0006-sim-worker-and-render-bridge.md) (fog mips), [ADR-0017](0017-anti-cheat-ranked-integrity.md),
  [ADR-0032](0032-ai-execution-tiers.md), GDD leaders and disasters, finding F12 in the
  [architecture review](../design/arch-review-v0.4.md)

## Context

Fog of war does not exist in the sim, but accepted decisions and shipped content assume it:

- ADR-0005 lists a `fogOfWar` system, and ADR-0006 reserves fog data in the render snapshot.
- ADR-0017's ranked detection is built on "commands targeting units not visible to the player". ADR-0014 has a per-player
  fog view for replays.
- The GDD uses vision throughout: scouts "give vision", Reinforce drops "anywhere you have vision", Grow Forest blocks
  line of sight, and storms cut vision by 50%.
- Four powers use `targeting: "pointWithVision"`, but nothing in `packages/sim` checks it, so they can be cast
  anywhere in range. The `blind` status of the sandstorm disaster is ignored too (`systems.ts`: "no fog layer yet").
  Content already defines `sightM` and `highGroundVisionBonusPct`; the sim uses the first only to pick targets and never
  reads the second.

No roadmap milestone lists fog. Balance data gathered without it will not hold, because it changes scouting, ambush and
turtling. It should therefore arrive before v0.5 tunes ranked.

The open question is whether visibility is a render effect or a game rule. If it is only drawn, the sim cannot validate
Reinforce, blind cannot affect targeting, and re-simulation has nothing to compare commands with.

## Decision

**We will compute visibility per team inside the sim with integer math, and use it as a rule for targeting and power
placement. Hiding things on screen is the client's job.**

1. **State.** Two bitsets per team, one bit per cell: `visible` and `explored`. On a 128×128 map each is 2 KB per team,
   and on 256×256 it is 8 KB. Because rules read them, both are hashed, snapshotted and included in `dumpState`.
2. **Update.** `visibilitySystem` runs after movement and before objectives. `visible` is rebuilt every 4 ticks (200 ms)
   for all teams on the same tick. The schedule counts ticks, never time.
3. **What a unit sees.** Cells within its content-defined `sightM`, plus `highGroundVisionBonusPct` when it stands on high
   ground, using precomputed integer disc offsets, except:
   - cells more than one height level **above** the viewer, so high ground hides what is on it;
   - forest cells more than 2 cells away.

   There is no ray casting, so a ridge hides its top but not the ground behind it. Aircraft ignore both exceptions.
4. **Sharing.** Allies share vision. Buildings and captured control points have sight. `reveal` adds cells.
   `blind` cuts sight by its magnitude in percent, which is how the existing global 50% storm effect is expressed.
5. **Rules that use it.**

   | Rule | Behaviour |
   | --- | --- |
   | Auto-targeting | only visible enemies |
   | `Attack` on a hidden entity | rejected and counted |
   | Target becomes hidden | the unit moves to the last seen cell, then goes idle |
   | Powers with `pointWithVision` targeting (such as Reinforce) | target cell must be visible |
   | Artillery and other area powers | allowed into fog; firing blind is a valid play |
   | Terraforming | with a Dozer on site, no extra check; while `allowUnitlessTerraform` is on, the cells must be visible |

6. **Rendering.** The worker posts the local team's `visible` and `explored` data when it changes. The main thread hides
   enemy units, health bars, minimap dots, effects and sounds in fog, and dims explored cells. The full state is still in
   memory, so map hacks remain possible, as ADR-0017 accepts.
7. **Terrain in fog.** The mesh always shows the true terrain, and edits by enemies in fog are not announced. A
   last-seen copy of the terrain per team is out of scope.
8. **Bots.** `BotView` hides enemies its team cannot see (ADR-0032). The takeover AI uses the same data.
9. **Rollout.** `fog: boolean` is a rule in the match descriptor (ADR-0026). It starts off, and becomes the default once
   the arena and playtests pass. The system and its hashed state bump `SIM_VERSION`; sight radii change
   `CONTENT_VERSION`.

## Alternatives considered

1. **Render-only fog on the main thread.** Cheapest, with no sim change. *Rejected because* vision could never be a rule.
   Reinforce, blind, storms and ranked detection all need it to be.
2. **Bresenham or shadow-cast line of sight.** More realistic. *Rejected because* it costs several times more per unit,
   and every terrain edit would change sight lines. The height rule captures most of the tactical value.
3. **Symmetric height rule (nobody sees across levels).** *Rejected because* high ground should reward its holder, which
   the +20% range bonus already does.
4. **Server-side fog filtering.** *Rejected* in ADR-0010 and ADR-0017: it needs a server-side sim.
5. **Coarse 4 m vision cells.** A quarter of the work. *Kept as the fallback* if the budget fails. It makes ridge edges
   look wrong at the current 2 m terrain resolution.

## Consequences

**Positive**

- Scouts, forests, storms and the four vision-targeted powers gain their designed purpose.
- Ranked detection gets the data ADR-0017 assumed.

**Negative / costs**

- All balance results so far were measured without fog and must be repeated.
- Bots written for full information will get weaker and need scouting behaviour.
- New players can lose to things they did not see. The tutorial must teach scouting.
- Up to 200 ms of visibility lag.

## Verification

- Determinism: a new golden replay with fog on matches in Node, Chromium, Firefox and WebKit.
- Property test: `visible` equals a brute-force reference on 1,000 random maps and unit layouts.
- Bench: ≤ 0.5 ms average and ≤ 2 ms on an update tick at 400 entities on 256×256. The total stays under the ADR-0015
  budget of 8 ms p95.
- Snapshot round trip with fog on keeps equal hashes for 5,000 ticks.
- Arena: with fog on, Hard still beats Easy, and no bot command targets a hidden unit.
- Playtest: ≥ 70% of testers can explain why an enemy was hidden from them.

## Revisit when

- The update exceeds its budget on 3v3 maps. Move to 4 m vision cells.
- Playtesters regularly complain about seeing ground behind ridges. Reconsider line of sight.
