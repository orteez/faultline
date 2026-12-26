# ADR-0041: Show disasters in the world and on the minimap, from current state

- **Status:** Proposed
- **Date:** 2026-12-25
- **Deciders:** WS-REN, WS-UX, WS-SIM, project owner
- **Related:** [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0007](0007-rendering-threejs-webgpu.md),
  [ADR-0013](0013-versioning-and-release.md), [ADR-0015](0015-performance-budgets-quality-tiers.md),
  [ADR-0033](0033-deterministic-fog-of-war.md), ADR-0040 (quality tiers, PR #69), [EXPERIENCE.md](../plan/EXPERIENCE.md)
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
| Earthquake | nothing else | Ground in a 4 m strip steps up one level and back after 0.5 s. Buildings lose health |
| Volcano | nothing else | The strip turns to bedrock for 45 s, then rises one level with a crystal patch |
| Meteor shower | nothing else | A crater, damage, and a crystal core in **a player's team colour** (see below) |
| Sandstorm | nothing else | Nothing, except that sight shrinks when fog of war is on |

Changed ground also gets the usual fresh-dirt tint. No renderer and no minimap code reads `activeDisaster`.

**Which disasters occur.** The sim picks by biome. I also ran 60 idle 12-minute matches per map in Light and in Chaos, and saw no others:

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
- The earthquake hurts **buildings only**. Its two height changes cancel out: 1 s later nothing had changed in 715 of
  724 strikes.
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
`activeDisaster` plus two new read-only fields. The marking is neutral in colour, ignores fog and quality tier, and is
gone when the danger is. Each disaster's own look comes second and never carries information alone.**

### 1. Data

`MatchStateDisaster` gains two integers, filled in `buildMatchState` (`worker.ts`):

```ts
/** Second end of a line-shaped disaster, in cells. Equal to cx, cy for any other shape. */
cx2: number;
cy2: number;
```

Nothing in the sim, its hash, the wire or the content changes. `radiusM`, `x` and `y` stay, but no drawing code may use
them.

A pure module, `apps/client/src/render/disaster-zone.ts`, turns state into cells:

```ts
disasterZone(d: MatchStateDisaster, map: { width; height; heights; terrain; flags }, hubs: readonly { x; y }[]):
  { hit: Int32Array; low: Int32Array; global: boolean }
```

- `hit` is the union of `shapeCells(...)`, the sim's own exported function, over the `damage` and `status` effects of
  the `DISASTERS` entry, minus cells within `ceil(hubSafeRadiusM / 2)` cells of a hub (`dx² + dy² <= r²`, whole cells).
- `low` is for the flood only: cells of the circle at or below `onlyBelowHeight`, not bedrock by type or flag, hubs
  spared as above. In the active phase it is the cells of the circle that are water now.
- `global` is true for the sandstorm. It has no cells.
- Shapes come from the content, never from numbers typed into the client. So a volcano's zone works with no extra code.
- It is recomputed when the disaster, the terrain or the list of known hubs changes, not every frame.

### 2. Phases

The clock is the tick being drawn, `from + alpha × (to − from)` of the snapshot pair. `remaining` counts down from the
last match state, which arrives every 4 ticks. `elapsed` is `totalTicks − remaining`.

| Phase | Zone in the world and on the minimap | Banner |
|---|---|---|
| Warning | `hit`, with `low` marked more densely | "Incoming: Earthquake · 8 s" and one line of effect |
| Active, first 1 s | `hit` fades out | "Struck: Earthquake" |
| Active, flood | border around `low` until the water goes | "Flooded: slows ground units · 41 s" |
| Active, sandstorm | frame around the minimap | "Sandstorm · 32 s" and its effect |
| Active, earthquake or meteor, after 1 s | nothing: there is no danger left | hidden after 3 s |

The effect lines: flood "Slows every unit inside; low ground floods". Earthquake "Damages buildings". Meteor "Heavy
damage; leaves a crystal core". Sandstorm "Sight halved, aircraft slowed" with fog of war, "Aircraft slowed" without.
The volcano gets "Damages everything inside". The coordinates go; the minimap answers "where".

Nothing is drawn once the match has an outcome, since no newer state would ever clear it.

### 3. The zone in the world

One new class, `render/disaster-overlay.ts`: a single mesh with a quad on top of each cell, at the cell's own height +
0.12 m. It follows cliffs, craters and water.

- **Border,** 2 m wide and inside the zone: 1 m of bone `#f4f1ea` outside, 1 m of ink `#17130f` inside.
- **Inside:** an even bone tint, from 10% to 25% as the warning runs out, and ink diagonals 0.5 m wide every 6 m at 35%.
  `low` cells have diagonals both ways.
- **Colours are two new art tokens,** `VFX.hazard.light` and `VFX.hazard.dark`. Together they work on every biome, snow
  included, and for every kind of colour vision, because light and dark carry the message, not hue. No warning colour
  did: amber `#ffb020` is Terra's telegraph and only 4.3 ΔE from a team colour. Bone alone is 7.5 ΔE from snow; ink is
  never under 15 from any ground.
- **Order:** no depth write, `renderOrder` 0, normal depth test. It lies on the ground, so units, health bars, capture
  rings and leader telegraphs are all drawn over it.
- **Size on screen,** by calculation: at the farthest zoom (190 m, 1080 px high) a metre is about 6 px in the centre.
  Each border band is 6 px and the smallest zone, the meteor's, is about 100 px wide.
- **The pattern never moves and never blinks.** A 40 m circle can fill most of the screen, and large moving or flashing
  stripes are a risk for photosensitive players.

### 4. The zone on the minimap

- The same cells, filled with bone at 60% and outlined in ink. They are drawn over the fog shade and under all unit
  dots.
- **A marker,** because a meteor's zone is only 6 px across on the City map: four corner brackets around the zone's
  bounding box, at least 14 px wide, and a small glyph beside it (drop, crack, rock, wind; a plain "!" for anything
  else). The brackets are a pointer and must not look like an area. They pulse once a second during the warning.
- **Sandstorm:** a frame of the same bone and ink around the minimap, with the wind glyph. The world gets no zone, since
  "everywhere" needs no border.

### 5. The individual looks

These reuse the pools and shaders of `CombatFx`. All state-driven parts look the same for every player.

| Disaster | Warning | Strike and after |
|---|---|---|
| Earthquake | Ink cracks grow from the middle of the strip to its ends. Their shape is seeded from the four coordinates | One line of dust and stone chunks along the strip. Cracks fade in 3 s, because the ground really does close |
| Meteor | A dark disc grows to the size of the zone. In the last 1.5 s a dark rock falls on it | `CombatFxSim.strike()`: fireball, stone chunks, smoke and a neutral ring |
| Flood | Thin rain over the circle | The real water, already drawn by the terrain. Rain stops |
| Sandstorm | Thin streaks along the ground, few at first | More streaks until it ends. Pale ones on snow, from the biome's fog colour |
| Volcano | Zone only | Zone only. No look until a map can have one |

- **Rain and streaks are stretched shards in the existing `solid` pool,** at most 64 alive. At size 0.05 they are the
  smallest particles there, and a full pool drops the smallest first. So a battle takes priority, and the total stays
  under 1,500.
- **The strike uses Terra's amber and brown tokens,** without the shock-wave red `#ff3b2f`. No effect uses red or blue.
- **The neutral crystal core gets a neutral colour.** Today owner 255 is taken modulo six team colours, which gives slot
  3's green in the default palette, in the world and on the minimap. Every neutral entity uses `RELATION_COLORS.neutral`
  instead.
- **Sandstorm may dim the picture by 0%.** Only streaks lower than 0.5 m are allowed, so they pass under units and bars.
  I measured the obvious alternative, mixing the ground toward the haze colour: at only 10%, one team colour of the
  deuteranopia palette falls from 19 to 9 ΔE against canyon bedrock. The sight loss is shown by the fog of war itself.
- **No change to sun, sky or fog,** as that would shift team colours.

### 6. Fairness

- **The zone, countdown, looks and sounds are public.** They ignore fog of war and are the same for players, spectators
  and replays.
- **One exception protects hidden hubs.** A hole in the zone would show where an enemy hub stands. So `hubs` comes from
  the fog-filtered snapshot (`shown`), never from `matchState.hubs`. Around a hub the player cannot see, the zone is
  drawn unbroken. It then shows too much danger, never too little, and tells them nothing about the hub.
- What the strike does to units and buildings in fog stays hidden: no damage numbers, deaths or debris from them.
- Ground heights are no secret, because ADR-0033 §7 shows the true terrain. So the flood's low cells reveal nothing.
- **No tier changes any of this** (ADR-0040 §7). The overlay, the looks and the minimap do not read the tier.

### 7. Reduced motion and photosensitivity

| | Normal | Reduced motion |
|---|---|---|
| Zone, countdown, minimap cells, banner text | shown | the same |
| Minimap brackets, banner pulse | once a second | steady |
| Camera | one short nudge at the strike (`VFX.shake.disaster`), fading to none at 120 m from the view's centre; a weaker one when an earthquake warning starts | none |
| Rain, sand streaks, falling rock | shown | none; the growing disc stays |
| Strike | one flash through the shared `FlashGate`, 3 a second at most for all explosions | no flash, half the chunks |

No full-screen flash in any mode. The content text asks for screen shake during the whole earthquake warning. We do not
do that: ten seconds of shake makes aiming harder and some people ill.

### 8. Joining late, reconnecting, seeking, pausing, speed

- **The zone, disc, cracks, falling rock and banner are functions of the current state and tick.** They hold no memory,
  so they are right after a join, a resync or a seek in either direction.
- **One-shot bursts** (dust, blast, nudge) fire when `elapsed` is under 1 s, the state is not `catchingUp`, and this
  disaster has not fired. The key is the tick at which the phase ends. `settle()` and a seek clear the key and the
  particles. Someone who arrives later sees the crater without the blast.
- **Paused:** the drawn tick stands still, so the countdown and the rock do too. When it has not moved for 250 ms, rain,
  streaks and pulses stop.
- **At 4× speed** the countdown runs four times as fast, but pulses and particles keep real time. So nothing blinks
  faster than once a second.

### 9. Sound

In this work, as the last PR. `GameSfx` gets two synthesised cues for everyone: `disasterWarning`, a low swell that
cannot be mistaken for an enemy power, and `disasterStrike`, a deep rumble. They play from the existing `disaster`
events, which the worker does not post during catch-up. Looping river or wind sounds wait until the game has an ambience
layer.

### 10. Cost

On the 680M at 1080p, High, in the 300-unit battle. **None of this has been measured yet.**

| | Budget |
|---|---|
| No disaster | 0 extra draws, no measurable time |
| During one, GPU | under 1.0 ms at the median, the flood filling the screen included |
| During one, CPU | under 0.3 ms a frame at p95 |
| Working out and uploading a zone (at most about 1,260 cells) | under 1 ms, at most once per terrain change |
| Extra draws | at most 3 |

If the flood misses the GPU budget, the diagonals go first, then the tint. The border and the minimap stay. Materials
are compiled during loading, so that the first warning does not stutter.

### 11. Order of work

| PR | What | Why here |
|---|---|---|
| 1 | `cx2`, `cy2`; `disaster-zone.ts`; minimap cells and marker; honest banner | The most value for the least risk, and no 3D |
| 2 | `disaster-overlay.ts` and the hazard tokens: the zone in the world | J10's core. **We could stop here** |
| 3 | Strikes: earthquake and meteor looks, the nudge, neutral colour for neutral entities | The two dramatic moments |
| 4 | Flood rain and sandstorm streaks | Mood only |
| 5 | The two sounds | Independent; may move earlier |

## Alternatives considered

**Source of the area**

1. **The worker posts the list of cells.** The worker holds the truth. *Rejected because* it repeats up to 1,260 cells
   five times a second, and it would have to post spared and unspared cells anyway, for §6. A test against the real sim
   (below) gives the same safety.
2. **Draw a circle from `radiusM`.** No new data. *Rejected because* it is wrong for four of the five disasters.
3. **Use the `disaster` events.** *Rejected because* they are not posted during catch-up, so a late joiner would see
   nothing. Adding a field to them also changes `sim.ts`, which the version guard protects.

**Drawing the zone**

1. **A mask in the ground shader.** It follows the terrain for free. *Rejected because* it adds a texture read to every
   ground pixel in every match, and ground detail already costs about 5 ms on High.
2. **The leader telegraph's flat ring.** Exists already. *Rejected because* hills bury it, it cannot show lines or
   spared ground, and it would look like an enemy power.
3. **A colour per disaster,** as in the Map Builder's overlay. *Rejected because* its blue and orange-red read as teams.
   Glyph and name tell them apart.

**Showing it through fog**

1. **Hide the zone in unseen ground,** like enemy telegraphs. *Rejected because* the banner already announces it to
   everyone, and J10 says "visible to all equally".
2. **Draw the exact zone to everyone.** *Rejected because* the holes give away hidden hubs.

**Sandstorm**

1. **A haze over the screen or the ground.** The classic look. *Rejected because* of the measured loss of contrast in
   §5.
2. **Banner and minimap only.** *Kept as the fallback* if PR 4 distracts players.

**Making the picture match the names,** with several meteors or an earthquake that lasts. *Out of scope:* that changes
content or the sim. Until then the picture shows what happens. A sky full of meteors that hit nothing would be a lie.

## Consequences

**Positive**

- Players can finally act on a warning: leave the circle, or see that only buildings are at risk.
- New disasters made from existing shapes get a correct zone and marker for free.
- No version bump, and old replays show disasters too.

**Negative / costs**

- The client repeats two sim rules, sparing hubs and choosing low ground. A sim change could make them disagree. The
  truth test is there to catch that.
- With fog on, a player may avoid ground near a hidden hub that was safe.
- It becomes obvious how little some disasters do. That is a content question.
- A bone and ink marking is less atmospheric than coloured glow.

## Verification

**Known** is everything under "Checked in the code". **Calculated:** sizes in pixels. **Assumed until measured:** all
costs, that the pattern is comfortable to look at, and that players understand it.

**Unit tests, without a renderer**

- **Truth test:** for each starter map with its real biome, in Light and Chaos over 20 seeds, run the sim to the strike.
  Units and buildings placed in and around the area lose health or get slowed if, and only if, their cell is in `hit`.
  Cells that turned to water equal `low` minus those that were water before. Includes lines clamped at the map edge,
  diagonals, a hub placed during the warning, and the volcano on the procedural map.
- **Fairness test:** with fog on, moving a hub that the team cannot see changes nothing in the zone. A hub in sight
  leaves its hole.
- Phase table of §2; the same picture from a state reached by playing, seeking or joining; one burst per disaster; none
  after a seek past it; no movement while paused; one pulse a second at 4×.
- The marker is 14 px or more for every disaster on every map. `hazard` tokens: ink is at least 15 ΔE from every ground
  colour.
- `pnpm fl golden check` and `pnpm fl versions check --base origin/main` pass without a bump or an exemption.

**Browser tests,** in `tests/determinism-e2e`, WebGL2 in three browsers. They skip where there is no WebGL2, as Firefox
on CI, with the helper `webgl2.ts` from PR #69. A fixed seed in Chaos reaches its first warning at 1:00 to 1:20. The
tests check that the overlay is visible in the warning and gone after the strike, on Low, Medium and High alike with the
same number of cells; that a second page joining mid-warning shows the same cells; that pausing freezes it; that reduced
motion runs without error; and that the state hash equals a run without drawing.

**On real hardware,** by the builder, as the median of 3 alternating runs on WebGL2 and WebGPU: the table in §10, with
the flood at default zoom in the 300-unit battle, and the longest frame at the first warning (no more than 50 ms).

**Screenshots for the project owner,** before PRs 2, 3 and 4 merge:

1. Each disaster's warning on each map where it occurs, at the default and the farthest zoom, minimap included.
2. The flood on Canyon and Marsh and the earthquake on snow, with units and health bars inside, in the default and the
   three colour-blind palettes.
3. The strike of the meteor and of the earthquake at 0, 0.3 and 1 s, and the sandstorm at its thickest beside the same
   view without it.
4. The same warning on Low and High, and with reduced motion.

## Revisit when

- A map with the `volcanic` biome ships: give the volcano its look.
- Meteors, the earthquake or lasting damage change in the content: §2 must then show danger for as long as it lasts.
- A new disaster hits several places at once: two fields are no longer enough, so post a list of shapes.
- An ambience audio layer exists: add river and wind.
- Playtesters cannot say, for 3 out of 4 warnings, where it will hit and what it does.
