# ADR-0041: Show disasters in the world and on the minimap, from current state

- **Status:** Accepted
- **Date:** 2026-12-25
- **Deciders:** WS-REN, WS-UX, WS-SIM, project owner
- **Related:** [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0007](0007-rendering-threejs-webgpu.md),
  [ADR-0013](0013-versioning-and-release.md), [ADR-0015](0015-performance-budgets-quality-tiers.md),
  [ADR-0033](0033-deterministic-fog-of-war.md), [ADR-0040](0040-graphics-quality-tiers-one-ladder.md), [EXPERIENCE.md](../plan/EXPERIENCE.md)
  J10 and §5

## Context

Five disasters are simulated, but a player learns of them from a text banner only. J10 asks for a warning in the world,
a timer and a minimap overlay, "visible to all equally".

### Checked in the code (`31431dc`)

**What a player gets today**

| | Warning | Strike and active phase |
|---|---|---|
| Every disaster | Banner: name, countdown, coordinates. One alarm sound, the same as for an enemy power | Banner: "Active", with a countdown. No sound |
| Flash flood | nothing else | Low ground turns to water for 60 s, then to mud for 90 s. World and minimap show both as ordinary terrain |
| Earthquake | nothing else | Ground in a 4 m strip steps up one level and back after 0.5 s. Turrets hit lose health |
| Volcano | nothing else | The strip turns to bedrock for 45 s, then rises one level with a crystal patch |
| Meteor shower | nothing else | A crater, damage, and a neutral crystal core, drawn as crystal |
| Sandstorm | nothing else | Nothing, except that sight shrinks when fog of war is on |

Changed ground also gets the usual fresh-dirt tint. No renderer and no minimap code reads `activeDisaster`.

**Which disasters occur.** The sim picks by biome. I also ran 60 idle 12-minute matches per map in Light and in Chaos,
and saw no others:

| Map | Off | Light (default) | Chaos |
|---|---|---|---|
| Sunlit Canyon | none | flood, earthquake, sandstorm | those and meteor |
| Crystal Marsh | none | flood | flood, meteor |
| Snow Ridge | none | earthquake, sandstorm | those and meteor |
| Overgrown City | none | earthquake | earthquake, meteor |

Light gives 3 to 3.5 per match, from 2:00 on. Chaos gives 4.6 to 5.8, from 1:00 on. **The volcano occurs on no map in
`maps/`.** Only the procedural test map in Chaos can have one, because it has no biome. The `disasterPool` in each map
file is not read by the sim. Crystal Marsh lists a storm there that can never come.

**The posted data does not describe the danger.** `matchState.activeDisaster` has `x`, `y` and `radiusM`:

- **`radiusM` is not the area.** A meteor hits 8 m; 20 is posted. An earthquake is a line, 120 m long and 10 m wide; 60
  is posted. A sandstorm covers the map; 128 is posted.
- **For a line, `x, y` is one end,** not the middle. The other end (`cx2`, `cy2`) stays in the worker. It cannot be
  guessed: ends are clamped to the map, which bends the line, and diagonal lines stop short of the second end.
- **Ground within 20 m of any hub is spared.** That is worked out at the strike, so a hub placed during the warning
  counts.

**What the effects really do** differs from their names and from the GDD:

- Damage and slow are dealt **once, at the strike**. Walking into the area later costs nothing, except for the flood's
  water.
- The flood slows **every unit in the full circle**, high ground included, for 60 s. Only cells at level 2 or lower get
  water.
- The flood may find no low ground. In 4 of 53 Canyon floods in Light, no cell turned to water.
- The earthquake hurts **turrets and power-spawned structures only**. A hub's five sockets are at most 13 m away, so
  they are always spared with it; its turrets are at 25.5 m. The two height changes cancel out: 1 s later nothing had
  changed in 715 of 724 strikes. On Overgrown City in Light this is the only disaster.
- The meteor shower is **one** meteor. The remaining 20 s are empty.
- The sandstorm halves sight only with fog of war on, which is off by default. Without it, it only slows aircraft.

**Limits that matter here**

- The version guard fails on any code change in `packages/sim/src`, except in the worker, `worker-protocol.ts` and three
  other files. A new sim file counts too.
- The particle pools hold 1,456, and ADR-0015 allows 1,500 on Low. There is no room for a new pool.
- High already takes about 15 of 16.7 ms in a 300-unit battle on a Radeon 680M.
- The existing telegraph is a flat disc at the height of its centre, so hills hide parts of it.

## Decision

**We will draw the exact cells a disaster hits, in the world and on the minimap, worked out on the main thread from
`activeDisaster` plus two new read-only fields. The marking has no hue, ignores fog and quality tier, and goes when the
strike is over. Looks for single disasters come later and never carry information alone.**

### 1. Data

`MatchStateDisaster` gains two integers, filled in `buildMatchState` (`worker.ts`). Nothing in the sim, its hash, the
wire or the content changes. `radiusM`, `x` and `y` stay, but no drawing code may use them.

```ts
/** Second end of a line-shaped disaster, in cells. Equal to cx, cy for any other shape. */
cx2: number;
cy2: number;
```

A pure module, `apps/client/src/render/disaster-zone.ts`, turns state into cells:

- **`hit`** is the union of the sim's own `shapeCells(...)` over **every** effect of the `DISASTERS` entry whose shape
  is not global, minus cells within `ceil(hubSafeRadiusM / 2)` cells of a known hub (`dx² + dy² <= r²`). For the four
  disasters that occur, this is exactly the area of damage and slow. For others it can include cells where only the
  ground changes, such as the volcano's later crystal patch.
- **`low`** is the part of `hit` that will turn to water: at or below `onlyBelowHeight`, not water yet, not bedrock by
  type or flag. Empty for every disaster but the flood.
- **`global`** is true when an effect covers the map, as in the sandstorm. It adds no cells.
- **Known hubs** come from `shown`, the fog-filtered and uninterpolated snapshot. Their positions are in metres, so the
  cell is `floor(x / 2)`.

It is recomputed when the disaster, a chunk that touches the zone, or the known hubs change, not every frame.

### 2. Phases

Everything follows from one number: `elapsed = drawn tick − strike tick`. The drawn tick is `from + alpha × (to − from)`
of the snapshot pair. The strike tick is `tick + remaining` in a warning state, and `tick + remaining − totalTicks` in
an active one. Both give the same number, so with the disaster's id it is **one key for both phases**.

Match state comes every 4 ticks, so the "active" state normally arrives up to 3 ticks late. **A warning that reaches 0
therefore counts as struck,** without waiting for it.

| Phase | Zone | Minimap marker | Banner |
|---|---|---|---|
| Warning | `hit`, with `low` marked | pulses | "Incoming: Earthquake · 8 s" and its effect |
| First 1 s after the strike | fades out | steady | "Struck: Earthquake" |
| Flood, until the water goes | none: the water shows itself | steady | "Flood · 41 s" and its effect |
| Volcano, until it rises | none | steady | "Lava has set · 30 s": "Ground locked, then rises" |
| Sandstorm, until it ends | none | frame, steady | "Sandstorm / blizzard · 32 s" and its effect |
| Earthquake, until the ground stops | `hit`, fading in its last second | steady | "Earthquake · 3 s" and its effect |
| Meteor, after 1 s | none: no danger is left | none | hidden after 3 s |

| Disaster | Effect line |
|---|---|
| Flood, warning | "Slows all units inside for 60 s, aircraft too. Marked ground floods" or, when `low` is empty, "… No ground here will flood" |
| Flood, after | "Units caught stay slowed. Water slows ground units", or only the first sentence if there is no water inside now |
| Earthquake, warning | "Splits the ground: one side rises, one drops. Damages turrets and outlying structures" |
| Earthquake, after | "The ground is splitting. Go round through the gaps" |
| Meteor | "Heavy damage. Leaves a crystal core: destroy it for +250 Supply" |
| Sandstorm | "Sight halved, aircraft slowed" with fog of war, "Aircraft slowed" without |
| Volcano, warning | "Damages everything inside" |

The coordinates go; the minimap answers "where". Nothing is drawn once the match has an outcome, since no newer state
would ever clear it.

### 3. The zone on the minimap

- The cells of `hit`, filled with bone `#f4f1ea` at 60% and outlined in ink `#17130f`. They are drawn over the fog shade
  and before pads, control points, power markers and units.
- **A marker,** because a meteor's zone is only 6 px across on the City map: four corner brackets, at least 14 px wide,
  around the bounding box of the zone *before* hubs are spared, and a small glyph (drop, crack, rock, wind; "!" for
  anything else). In the warning it pulses once a second.
- **Sandstorm:** a frame in the same colours around the minimap, with the wind glyph.

### 4. The zone in the world

One new class, `render/disaster-overlay.ts`: a single mesh with a quad on top of each cell, at the cell's own height +
0.12 m, so that it follows cliffs and craters.

- **Border only,** 2 m wide and inside the zone: 1 m of bone outside, 1 m of ink inside. **No tint inside:** 10% bone
  takes the deuteranopia team colour `#e63380` from 19 to 11 ΔE on canyon bedrock, 25% to 9.
- **`low` cells have ink diagonals in one direction,** 0.5 m wide every 6 m at 35%. They mean "this will flood".
- **The pattern never moves or blinks.** Banner and minimap carry the countdown. A 40 m circle can fill most of the
  screen, and large moving or flashing stripes are a risk for photosensitive players.
- **If the screenshots show that players miss a border-only zone,** the fallback is a denser border, not a tint.
- **Bone and ink are art tokens,** `VFX.hazard.light` and `VFX.hazard.dark`. Light and dark carry the message, not hue.
  One of the two is always at least 34 ΔE from the ground, seen, explored or unexplored, in every biome. Ink alone falls
  from 15 to 5.7 in unexplored fog, and bone alone is 7.5 from snow. Amber, the usual warning colour, is Terra's
  telegraph and only 4.3 from a team colour.
- **Order:** `renderOrder` −1, depth test on, no depth write. The Dozer ghost and the soft unit discs are transparent at
  0, so 0 is not low enough. Units, bars, rings and telegraphs are all drawn over it.
- **A chunk's quads move when that chunk is remeshed,** not when the message arrives. The terrain remeshes on a budget,
  and the zone must not float or sink in between.
- **Size,** by calculation: at the farthest zoom (190 m, 1080 px high) each border band is about 6 px, and the smallest
  zone, the meteor's, about 100 px wide.

### 5. Looks of the strike

Built last, and decided from screenshots. Only the earthquake and the meteor get one:

- **Earthquake:** ink cracks grow through the warning from the middle of the zone, then a line of dust and stone, and
  the cracks fade in 3 s. The middle is taken from the zone's cells: on a diagonal it is not halfway between the posted
  ends.
- **Meteor:** a dark disc grows to the zone's size, and in the last 1.5 s a dark rock falls on it. The blast is a
  **new** method, `CombatFxSim.strike()`, on the existing pools: amber and brown from Terra's tokens and a ring without
  the shock-wave red `#ff3b2f`. No red or blue anywhere.
- **One camera nudge** at either strike (`VFX.shake.disaster`), fading to none 120 m from the view's centre.

**The sandstorm dims the picture by 0%.** This is a design choice. Mixing 10% of canyon's haze colour into the ground
raises the contrast of some team colours, but lowers it for 106 of 144 pairs of team colour and ground. Fog of war
itself shows the loss of sight. For the same reason sun, sky and fog do not change.

### 6. Fairness

- **Zone, countdown and sounds are public.** They ignore fog and are the same for players, spectators and replays.
- **The marking does not point at hidden hubs.** A hole in the zone would, so ground around a hub the player cannot see
  is drawn as hit. That can show too much danger, never too little. Main hubs get no special case.
- **Hints remain, as today.** The water really stops short of a hidden hub, and ADR-0033 §7 shows the true terrain.
  Targets are also picked away from hubs. This ADR adds no hint of its own. That is why the flood gets no border while
  the water stands: it would trace the dry hole for 60 s.
- What the strike does to units and structures in fog stays hidden.
- **No tier changes any of this** (ADR-0040 §7).

### 7. Reduced motion, joining late, pause and speed

- **Reduced motion:** marker and banner do not pulse; no nudge, falling rock or flash; half the stones. Zone, disc,
  cracks and text stay.
- **Flashes** go through the shared `FlashGate`, 3 a second at most. There is no full-screen flash and no shake during a
  warning, although the content text asks for one: ten seconds of shake makes aiming harder and some people ill.
- **Zone, marker, banner, cracks, disc and rock are functions of state and drawn tick,** so they are right after a join,
  a resync or a seek either way.
- **One-shot bursts** fire when `elapsed` is 0 to 1 s, the state is not `catchingUp`, and the key has not fired.
  `settle()` and a seek clear the key.
- **Paused,** the drawn tick stands still, and pulses stop. **At 4×** the countdown is faster, but pulses keep real
  time.

### 8. Sound

Two synthesised cues in `GameSfx`, for everyone: `disasterWarning`, a low swell unlike the alarm of an enemy power, and
`disasterStrike`, a rumble. They play from the `disaster` events, which the worker does not post during catch-up.

### 9. Cost

Budgets on the 680M at 1080p, High, in the 300-unit battle. PR 2's results are under Verification.

| | Budget |
|---|---|
| No disaster | 0 extra draws |
| During one | GPU under 1.0 ms at the median, CPU under 0.3 ms at p95, at most 3 extra draws |
| Working out and uploading a zone (about 1,260 cells at most) | under 1 ms |

If the flood misses it, the diagonals go; the border stays. Materials are compiled during loading, so that the first
warning does not stutter.

### 10. Order of work

| PR | What |
|---|---|
| 1 | The two fields, `disaster-zone.ts`, the hazard tokens, minimap zone and marker, honest banner |
| 2 | `disaster-overlay.ts`: the zone in the world. **We could stop here** |
| 3 | The two sounds |
| 4 | Strike looks for earthquake and meteor, decided from screenshots |

PR 1 also changes `makeDisaster` and the coordinate checks in `apps/client/test/multiplayer-panel.test.ts`.

**Amended 2026-12-25: the crystal core pays.** Ordered to, units attack it; the player whose hit destroys it gets
250 Supply at once (`rules.crystals`). No unit picks it as a target by itself. It is drawn as a cluster of shards in the neutral
grey that everything unowned has.

**Cut, possible later:** rain over the flood, sand streaks, a nudge when an earthquake warning starts, ambient loops, a
look for the volcano.

### 11. Open question for the project owner

Should the content match its names, with several meteors and an earthquake that lasts? **It blocks nothing here.** That
would change content or the sim, in work of its own. Until then the picture shows what really happens.

**Amended 2026-12-25: the earthquake lasts.** The two height changes no longer cancel out. Over 4 s, from the first
end of the line to the second, an 8 m strip splits: one side rises a level and the other drops one, except for a seeded
gap in every 20 m. The ground changes only inside `hit` (the 10 m damage line covers the strip), so the zone is still
what the disaster hits; which cells stay as gaps is drawn at the strike and is not shown beforehand. The zone therefore
stays while the ground changes. A truth test compares the changed cells with `hit`.

## Alternatives considered

**Source of the area**

1. **The worker posts the list of cells.** *Rejected because* it repeats up to 1,260 cells five times a second, and has
   to post spared cells too, for §6. The truth test gives the same safety.
2. **A circle from `radiusM`.** *Rejected because* it is wrong for four of the five disasters.
3. **The `disaster` events.** *Rejected because* they are not posted during catch-up, so a late joiner would see
   nothing.

**Drawing the zone**

1. **A mask in the ground shader.** *Rejected because* it adds a texture read to every ground pixel in every match.
2. **The leader telegraph's flat ring.** *Rejected because* hills bury it, it cannot show lines or spared ground, and it
   looks like an enemy power.
3. **A colour per disaster,** as in the Map Builder. *Rejected because* its blue and orange-red read as teams.

**Fog**

1. **Hide the zone in unseen ground.** *Rejected because* the banner already announces it, and J10 says "visible to all
   equally".
2. **Draw the exact zone to everyone.** *Rejected because* the holes give away hidden hubs.

**Changed after a separate review.** A reviewer rebuilt `hit` and `low` from the first draft and compared them with 246
real strikes, without one wrong flood cell. They chose these changes:

| First draft | Now | Why |
|---|---|---|
| Tint and diagonals over the whole zone | Border, and diagonals on `low` only | The tint failed the contrast test that had ruled out haze |
| Border around the flood's water | None | It traced the dry hole around a hidden hub |
| `hit` from damage and status only | From every effect | A disaster that only changes terrain had an empty zone |
| Rain, streaks and a second nudge | Cut | Mood, for its own cost and risk |

## Consequences

**Positive**

- Players can act on a warning: leave the area, or see that only turrets and outlying structures are at risk.
- A new disaster made from existing shapes gets a zone that misses no cell, though it may show too many.
- No version bump, and old replays show disasters too.

**Negative / costs**

- The client repeats two sim rules, sparing hubs and choosing low ground. The truth test is there to catch a drift.
- With fog on, a player may avoid safe ground near a hidden hub.
- It becomes obvious how little some disasters do.
- A border is easier to miss than a filled area. The screenshots decide.

## Verification

**Known:** everything under "Checked in the code". **Calculated:** sizes in pixels, and contrast from the raw tokens,
without lighting. **Assumed until measured:** all costs, and that players understand the marking.

**Unit tests**

- **Truth:** each starter map with its real biome, Light and Chaos, 20 seeds, **through the worker host**, because
  `buildMatchState` is not exported. The zone comes from the posted state and is compared with the sim at the strike.
  All units belong to one team and nothing else fires, so that no combat damage counts. Entities the disaster can affect
  lose health or are slowed if, and only if, their cell is in `hit`. Cells that turned to water equal `low`. Includes
  clamped and diagonal lines, a hub placed during the warning, and the volcano on the procedural map, whose damage must
  lie within `hit`.
- **Fairness:** a fogged sim whose snapshot goes **through `FogView.filter`**. Moving a hub the team cannot see changes
  neither zone nor marker; one in sight leaves its hole. A list already filtered by hand would prove nothing.
- **Phases:** the tables of §2; a warning at 0 whose active state is 3 ticks late; one key for both phases; one burst
  per disaster and none after a seek past it; the same picture after playing, seeking or joining; pause and 4×.
- **Contrast:** in each biome, seen, explored and unexplored, bone **or** ink is at least 30 ΔE from every ground
  colour.
- The marker is at least 14 px for every disaster on every map.
- `pnpm fl golden check` and `pnpm fl versions check --base origin/main` pass without a bump.

**Browser tests** in `tests/determinism-e2e`, WebGL2, skipped with PR #69's `webgl2.ts` where there is none, as in
Firefox on CI. A fixed seed in Chaos warns at 1:00 to 1:20. The overlay shows in the warning and is gone after the
strike; a page that joins mid-warning shows the same cells; pausing freezes it; reduced motion raises no error. Two
cheap guards, not evidence of fairness or determinism: the same cells on every tier, and the same state hash with and
without drawing.

**On real hardware,** by the builder: §9, as the median of 3 alternating runs on WebGL2 and WebGPU, with the flood at
the default zoom. The longest frame at the first warning is 50 ms or less.

**Screenshots for the project owner,** before PRs 2 and 4 merge:

1. Each disaster's warning on each map where it occurs, at default and farthest zoom, minimap included.
2. The flood on Canyon and Marsh and the earthquake on Snow Ridge, with units and bars inside, in all four palettes.
3. PR 4: both strikes at 0, 0.3 and 1 s, also with reduced motion.

### Results for PR 2, the zone in the world (2026-12-25)

Radeon 680M, Chrome, a production build, 1080p, the 300-unit battle on Sunlit Canyon, WebGL2 and WebGPU, High and Low,
median of 3 alternating runs. The battle scene ends by elimination at tick 640, before any real disaster, so a flood
warning was **placed in the page's posted match state** (radius 40 m, 1,257 cells, default zoom). It is drawn by the
same code as a real one. GPU time is from timer queries.

With vsync, settled, without → with the disaster:

| | WebGL2 High | WebGL2 Low | WebGPU High | WebGPU Low |
|---|---|---|---|---|
| GPU ms, p50 | 13.07 → 12.52 | 6.03 → 6.06 | 11.44 → 11.38 | 5.10 → 4.99 |
| CPU ms, p95 | 3.4 → 3.8 | 2.5 → 3.0 | 2.9 → 3.3 | 2.4 → 2.9 |
| CPU ms, p95, zone placed but overlay switched off | 3.9 | 3.0 | 3.4 | 2.9 |
| Longest frame in the 2 s after the first warning, ms (separate runs) | 16.8 → 33.3 | 16.8 → 16.8 | 16.8 → 16.8 | 16.8 → 16.8 |

| Budget | Result |
|---|---|
| No disaster: 0 extra draws | met: the mesh is hidden after the first frame, and `update` is below the timer's 0.1 ms |
| GPU under 1.0 ms at the median | met. With the frame rate unlocked the difference was +0.08 to +0.26 ms |
| CPU under 0.3 ms at p95 | **missed for the disaster as a whole: +0.4 to +0.5 ms.** With the overlay switched off it is the same, so it comes from the banner and minimap of PR 1. The overlay's own `update` is below 0.1 ms |
| At most 3 extra draws | met: 1 for the overlay |
| Working out and uploading a zone under 1 ms | met with vsync, narrowly: working out 0.27 ms (p95 0.66, in Node), building 0.4 to 0.7 ms, upload at most 0.1 ms. **Missed with the frame rate unlocked on WebGPU High,** where the upload took 3.8 ms, probably waiting for queued frames |
| Longest frame at the first warning 50 ms or less | met: 33.3 ms, one skipped vsync, in all 3 runs on WebGL2 High and 1 of 3 on WebGPU High |

The border stays, and so do the diagonals. In the screenshots the border was clear on every map, at both zooms and in all
four palettes, so the denser variant of §4 was not needed. The diagonals are faint on Crystal Marsh. The pictures with
units also use a placed warning, and show only the local player's health bars, since the others show once damaged.
**Whether players understand the marking is still untested.**

## Revisit when

- A map with the `volcanic` biome ships: give the volcano its look.
- The content changes when or how often a disaster hurts: §2 must show danger for as long as it lasts.
- A disaster hits several places at once: two fields are no longer enough, so post a list of shapes.
- Playtesters cannot say, for 3 out of 4 warnings, where it will hit and what it does.
