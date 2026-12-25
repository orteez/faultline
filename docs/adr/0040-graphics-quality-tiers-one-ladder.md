# ADR-0040: Graphics quality tiers as one ladder, stepped down by frame pace

- **Status:** Proposed
- **Date:** 2026-12-25
- **Deciders:** WS-REN, WS-OPS, project owner
- **Related:** Refines [ADR-0015](0015-performance-budgets-quality-tiers.md) §3, the tier table of
  [ADR-0007](0007-rendering-threejs-webgpu.md) and [ADR-0024](0024-render-performance-instrumentation.md) §1;
  [ADR-0018](0018-telemetry-privacy-balance.md), [ADR-0023](0023-client-and-editor-browser-tests.md),
  [EXPERIENCE.md](../plan/EXPERIENCE.md) §7

## Context

ADR-0015 §3 promises four quality tiers, a choice at startup and adaptation at runtime. Since then the client gained
light and shadow, a detailed ground shader, 3D models and combat effects. A player with a slow GPU has one control:
Shadows.

### What the code does today (`63d80ba`, three.js 0.187.0; paths are under `apps/client/src/`)

**Part of ADR-0015 §3 is already built, for shadows only:**

- `render/shadow-quality.ts` has the levels off, low (1024 map) and high (2048 map), a first choice from the GPU's name,
  and `AutoShadows`. That steps down when p90 of the last 120 frame intervals stays above 18 ms for 3 s. It waits 5 s
  after each step. If the steps gain nothing, it goes back, and then only steps again for a pace 10% slower.
- The level also picks the ground shader: full at Shadows High, lite otherwise (`game.ts:1154`). With shadows off, units
  get a soft disc instead.
- The Shadows setting is saved, and applies without a reload.

**The rest is not built.** The pixel ratio is `min(devicePixelRatio, 2)` for everyone (`game.ts:216`). There is no tier
setting, no choice between tiers, no micro-benchmark and no step up. `FrameStats.tier` is the constant `"high"`, so every
local telemetry event says "high", whatever is drawn. In the `VFX` art tokens, `particleScale`, `bloom` and
`terraform.chunkCount` have a value per tier, but nothing reads them.

| Setting | Can it change during a match? (read from three.js, not timed) |
|---|---|
| Pixel ratio | Yes. The frame buffers are allocated again. No shader depends on it |
| Shadow map size | Yes. One texture is allocated again |
| Ground shader full/lite | Yes. The first use of the other shader compiles it. After that both are kept |
| Shadows on/off | Yes, but every lit material is compiled again, **in both directions**: `castShadow` is in the shader's key, and unused pipelines are freed |
| Antialiasing (4× MSAA) | No. It is fixed when the renderer is created, and is part of every pipeline |
| Stencil, buffer format | No. Same reason. Combat smoke needs the stencil |
| Particles | Nothing to change: the fixed pools hold 1,456, under the 1,500 that ADR-0015 allows on *low* |
| Model detail (LOD) | Exists, chosen by zoom and crowd size. Left alone here |

### What is measured

From PRs #42, #47 and #64, on a Radeon 680M (a 2022 integrated GPU), 300 units, 1080p, median frame:

| Change | Cost |
|---|---|
| Full ground shader instead of lite | **+4.9 to 5.6 ms** |
| Shadows on instead of off | **+1.6 to 2.1 ms**, and draws go from 62 to 118 |
| 2048 shadow map instead of 1024 | nothing measurable |
| Combat effects | no extra CPU time (p95 5.8 ms against 6.1 ms without, on a shared machine). **GPU cost never measured** |
| Pixel ratio | **never measured** |

By calculation, the frame buffers take about 56 bytes a pixel (4× MSAA, half-float colour, depth and stencil). A
1440 × 900 window takes about 290 MB at ratio 2, 160 MB at 1.5 and 70 MB at 1. ADR-0015 allows a low-tier machine 350 MB
for everything.

### Three problems in the way

1. **The documents disagree.**

   | | Step down | Order | Step up |
   |---|---|---|---|
   | ADR-0015 | p90 > 18 ms for 3 s | render scale, particles, shadows, post | p90 < 11 ms for 20 s |
   | EXPERIENCE §7 | p95 > 18 ms for 5 s | particles, shadows, resolution, terrain LOD | 60 s of headroom |
   | Code (shadows) | p90 > 18 ms for 3 s | shadows | only when stepping down gained nothing |

2. **A 60 Hz screen hides headroom.** Frames arrive every 16.7 ms whether the GPU needs 3 ms or 15. So "p90 < 11 ms" can
   never be true there.
3. **The smoothed frame time that ADR-0024 wants the controller to read is the wrong signal.** `FrameStats` computes it from
   `frameMs`, which is CPU time without the GPU. The F3 graph draws `frameMs` too, so it can look green at 20 fps. The
   interval between frames is what the player sees.

`AutoShadows` also has two faults that a wider ladder would make worse. Below 24 fps its 120 frames reach back past the 5 s
wait, so it judges a new level partly by frames of the old one. And its 3 s timer keeps running while the tab is hidden,
so it can step on the first frame after the return.

## Decision

**We will put the quality settings that exist on one ladder of six rungs. Three rungs are the tiers Low, Medium and High.
Auto starts where today's game starts, and only steps down, when frame intervals show that the pace is too slow. The next
match tries one rung higher.**

### 1. The ladder

| Rung | Tier | Pixel ratio, at most | Ground | Shadows |
|---|---|---|---|---|
| 0 | **High** | 2 | full | 2048 |
| 1 | | 2 | lite | 1024 |
| 2 | **Medium** | 1.5 | lite | 1024 |
| 3 | | 1 | lite | 1024 |
| 4 | | 1 | lite | off, soft discs |
| 5 | **Low** | 0.75 | lite | off, soft discs |

- **High is what a machine with a known discrete GPU draws today.** Rung 1 is what every other GPU draws today.
- **The order** gives up decoration first and sharpness below the screen's own pixels last, because sharpness is what a
  player reads units by. Among the rest, the step without a compile comes first.
- The drawn ratio is `min(devicePixelRatio, cap)`. **A rung that would change nothing on this screen is skipped.** At ratio
  1 that leaves rungs 0, 1, 4 and 5.
- **Particles are the same at every tier.** The pools already fit the low tier's limit, and thinner smoke would show more of
  the units behind it. Their GPU cost in a battle is measured (see Verification) before this is final. The unread particle tokens stay
  unread.
- **MSAA stays at 4× everywhere.** Turning it off needs a reload and makes Low flicker. The builder measures what it would
  save (see Verification); a saving of 2 ms or more on Low reopens this.
- **There is no Ultra yet.** Nothing in the code would make it look better than High at a pixel ratio of 2 or less. An
  option that does nothing is a false promise. The art tokens keep the name.
- **Later work, not in this ADR:** bloom, tilt-shift, ambient occlusion, terrain LOD, a tier bias for model LOD, more shadow
  cascades, half-size textures, a 30 fps battery saver. Each becomes a column of this table when it exists.

The table is data, in one pure module, `render/quality.ts`. One function applies a rung, at the start of a frame and before
drawing, so that a resized canvas is never shown empty. It also replaces the pixel ratio in the resize handler, which today
misses a move to another screen.

### 2. Where Auto starts

| What the GPU says | Start |
|---|---|
| Software renderer (`swiftshader`, `llvmpipe`, …, or WebGPU's `isFallbackAdapter`) | rung 5 |
| A discrete GPU known by name (today's list) | rung 0 |
| Anything else, **including no name at all** | rung 1 |

So on its first match, no real GPU gets less than it does today. A browser that hides the GPU gives today's picture, not
Low.

**The last match counts too.** Auto saves its rung in `localStorage` (`faultline.quality.v1`, with the GPU name and the
backend) after 60 s of judged play, and at each later step. The next match starts one rung *above* the saved one, but never
above the table. A weak machine then goes down at most one step per match in the usual case, instead of all of them. A
machine that was only busy once climbs back by itself. Choosing Auto again in the settings forgets the saved rung.

**A better name (last PR, optional).** On WebGPU the name can be as vague as "amd rdna-2", which fits both a laptop chip and
a gaming card, so a fast Radeon starts at rung 1 today. WebGL usually gives the full name. When WebGPU's answer names no
known GPU, the client may open a throwaway WebGL2 context once and read it there. This may only raise the start.

**No micro-benchmark in the first version.** ADR-0015 wants one "during the menu", but the page boots straight into a match.
A benchmark would delay the first frame by 1.5 to 2 s, out of a 4 s warm budget, while shaders compile and the map is
built, so it would also measure the wrong thing. The first seconds of the match are a better test.

### 3. When Auto steps down

One controller, `AutoQuality`, replaces `AutoShadows`. Two controllers reading the same signal would undo each other's
work.

- **Signal:** the interval between drawn frames, over the last 2 s *of time*. The controller keeps its own samples and
  clears them at every step.
- **Budget:** 18 ms, or 1.1 × the display's own pace if that is more. The pace is the fast end (p10) of
  `requestAnimationFrame` intervals while the page loads, before anything is drawn. It counts only with 20 samples or more,
  and is capped at 34 ms.
- **Rule:** p90 over budget for 3 s means one rung down. Then nothing is judged for 5 s, while buffers and shaders settle.
- **Very slow:** when p90 is over 40 ms, it goes straight to the next tier. From High to Low that takes about 16 s instead
  of 40 s.
- **No gain:** a step helped if p90 fell by 5% or more. With vsync, one step may show nothing and the next a lot, so steps
  without a visible gain are judged together. If the bottom is reached without one, quality was not the cause. Auto returns
  to where that run began, and only steps again for a pace 10% slower. This is what `AutoShadows` does today.
- **Never during a big moment:** a step waits while a power's telegraph is drawn and for 3 s after, but for 10 s at most.

**Auto never steps up during a match,** except for that return. This is the hysteresis: a ladder with one direction cannot
flap. Trying a higher rung would mean guessing, because the screen hides headroom. An RTS also gets heavier as it goes on:
a calm minute would raise the quality just before the next battle, when a hitch hurts most.

**The numbers, reconciled.** ADR-0015's p90 and 3 s stay, because they are in the code and tested; EXPERIENCE's p95 over 5 s
reacts later and to rarer spikes. Both step-up rules go. Both orders are replaced by §1, because particles, which they put
first or second, are the same on every rung. "Never mid-ultimate" stays.

### 4. What must not cause a step

| Case | What Auto does |
|---|---|
| Tab hidden, or a gap over 1 s | Drops its samples and waits 5 s again |
| Loading, first frames | The 5 s wait starts at the first drawn frame |
| Models arriving after the start | Compiled ahead already. One spike cannot hold p90 up for 3 s |
| Catch-up after a reconnect, replay seek | Not called, since nothing is drawn. Samples dropped and 5 s of wait afterwards |
| 50 Hz screen or 30 fps battery saver | The measured pace raises the budget. If it was not measured, the no-gain rule returns |
| 120 or 144 Hz screen | The budget stays 18 ms. 60 fps is the promise; a player who wants more picks a lower tier |
| Slow sim | Not an input. The sim runs in a worker and cannot delay a frame directly |
| Slow main thread | If p90 of CPU time alone is over budget, fewer pixels cannot help. Only the shadows rung may be tried, since it halves the draws. The no-gain rule judges it |
| Resized window, or a manual change | Samples dropped, 5 s of wait |
| Benchmark, or a fixed tier | Auto is off |

### 5. Settings

- **Quality: Auto (recommended), Low, Medium, High.** Saved as `quality` in `faultline.settings.v1`; missing or unknown means
  Auto. It applies at once. Under Auto the panel shows where it stands, such as "Auto · now Medium".
- **Shadows stays, as an override.** Its `auto` value is shown as "Match quality" and follows the ladder. Off, Low and
  "High + ground detail" fix shadows and ground, and Auto then skips those rungs. Choices already saved keep their
  meaning.
- **A fixed tier is never changed by the game,** however slow it gets.
- **`?quality=low|med|high|auto`** overrides the setting for one page load and is not saved. Tests and benchmarks use it.
  `?bench=` without it means `med`, as ADR-0015 says.

### 6. What is shown and recorded

The F3 panel gains these lines, and its graph shows intervals instead of CPU time:

```text
frame     p50 16.7  p95 18.1 ms   cpu p95 5.2 ms
quality   auto · med (rung 2 of 5) · ratio 1.5 of 2 · shadows 1024 · ground lite
judge     p90 17.0 / budget 18.3 ms · display 16.7 ms
last step ratio 2 → 1.5, 33.4 → 17.0 ms, 40 s ago
gpu       amd rdna-2 (unknown class)
```

When Auto is holding back, `judge` says why: `waiting`, `cpu`, `telegraph`, `no gain`.

In the local log, `tier` becomes the real one. A rung between two tiers takes the name of the lower one. The 30 s `perf`
event gains `intervalP95Ms`, and `tierChanges` from ADR-0018, and a change of the setting is logged. The export holds the
GPU's class (software, discrete, unknown), never its name. **Nothing is sent:** the log leaves the browser only when the
player exports it, as today.

### 7. Fairness

**No tier may change what a player can know.** The tier code gets only a rung, never game state, apart from one flag that
says a telegraph is on screen. It may set the pixel ratio, the shadow map and the ground shader, and nothing else.

- Fog, unit visibility, health bars, selection, telegraphs, capture rings, the camera and view distance do not read the
  tier. Both ground shaders show the same cliffs, ramps, layers and fog. The HUD and minimap are not in the 3D canvas and
  stay sharp.
- Units hidden by fog cast neither a shadow nor a disc. This is tested today.
- **One real risk: thin health bars at Low.** At the farthest zoom in a 1080-pixel-high window, an infantry bar's fill is
  about 1.05 pixels high at ratio 1, and 0.8 at 0.75. If its check under Verification fails, Low stops at ratio 1 and rung 5 goes. The
  bars do not change, or they would differ between tiers.
- **The sim is not touched.** It runs in the worker, which is not told the tier. No `SIM_VERSION`, protocol or content
  change.

### 8. Order of work

| PR | What | Risk |
|---|---|---|
| 1 | Honest numbers: intervals in the F3 panel, the log and the export; the real tier name | none visible |
| 2 | The table, the Quality setting, `?quality`, the resize fix, and the browser tests. Auto still means today's `AutoShadows` | low |
| 3 | `AutoQuality` replaces `AutoShadows`: display pace, saved rung, the other ground shader compiled ahead | the real change |
| 4 | Optional: the WebGL name for WebGPU machines | start time |

PR 2 brings the first measurements of the pixel ratio, **before** PR 3 relies on the order of the rungs. If they contradict
the order in §1, the table changes and this ADR is amended. PR 2 also points the tier tables in ADR-0007 and ADR-0015
here. PR 3 does the same for the adaptation rules in ADR-0015, ADR-0024 §1 and EXPERIENCE §7.

## Alternatives considered

1. **A manual setting only.** The simplest, and PR 2 alone delivers it. *Rejected as the end state because* most players
   never open the settings, as ADR-0015 says, and because Auto for shadows exists already. It is the fallback if PR 3 fails
   its checks.
2. **Dynamic resolution only,** changing the pixel ratio continuously. No compiles, and it helps every GPU-bound scene.
   *Rejected because* it blurs units to save decoration: the full ground shader alone costs about 5 ms. It also reallocates every
   frame buffer at each change, and it needs to see headroom, which vsync hides.
3. **Keep `AutoShadows` and add a second controller for resolution.** The smallest change to the code. *Rejected because*
   both would react to the same slow frames, and neither could tell whose step helped.
4. **Step up during a match by trial, waiting longer after each failure.** *Rejected because* each failed trial is seen
   twice, going up and coming down, and trials would succeed in calm minutes and fail in battles.
5. **Judge by GPU timers.** They show headroom even with vsync, and three.js supports them on both backends. *Deferred
   because* many browsers and drivers do not offer them, so the interval rule is needed anyway. They are the way to a real
   step up.
6. **The micro-benchmark now.** *Rejected for the first version,* see §2.
7. **A large table of GPU names.** *Rejected because* it needs constant care and is useless where the name is hidden. A
   wrong start costs seconds, once.
8. **Four tiers now, with Ultra as an unlimited pixel ratio and a 4096 shadow map.** Possible with today's code. *Rejected
   for now because* most screens would show no sharper picture, its cost is unknown, and Ultra would change meaning when
   bloom arrives.

## Consequences

**Positive**

- A slow GPU gets a playable game without the player doing anything, also when shadows are not the cause.
- On its first match, no real GPU starts with less than it does today.
- One table answers "what does Medium mean?", and one controller answers "why did it change?".
- The panel and the log stop calling every machine "high" and stop hiding GPU time.

**Negative / costs**

- A slow machine still plays its first 8 to 40 s slowly, and sees the picture change in steps.
- Something that slows the computer for a few seconds can lower quality for the rest of the match. The way back is the next
  match, or choosing a tier.
- Turning shadows off or on compiles every lit shader. This happens today too, but its length has never been measured.
- A strong GPU with a hidden name stays at rung 1 until the player picks High, as today.
- Players on 144 Hz screens get no help from Auto between 60 and 144 fps.
- Three tiers and two backends make six combinations to test.

## Verification

### Known, assumed, still to measure

- **Known,** from the code or the PRs: everything under Context that is not marked as calculated.
- **Assumed:** that a lower pixel ratio saves enough to deserve its rungs; that loading leaves the main thread free enough to
  measure the display's pace; that waiting for the GPU does not show up as CPU time; what each browser says about the GPU.
  MDN only promises that WebGPU's fields may be empty and differ by browser, and that Firefox can hide the WebGL name.
- **Not known:** anything about Iris Xe, a discrete GPU, or a Mac. All figures come from one 680M.

### Unit tests (pure, no renderer)

`AutoQuality` is fed intervals, CPU times and a clock. The tests cover: one test per row of §4; one rung at a time, and a
whole tier above 40 ms; skipped rungs at ratios 1, 1.25 and 2; steps judged together under vsync; the return after no gain,
at 20 and 33.3 ms; samples cleared at a step, checked at 10 fps; the telegraph hold and its 10 s limit; fixed Shadows
removing rungs; and that no sequence of 10,000 random paces makes it go up, except for that return. Further tests cover the
start table, the saved rung, broken or missing storage, and old settings files. The existing `AutoShadows` tests move over
with the behaviour they describe.

### Browser tests

In `tests/determinism-e2e`, for `low`, `med` and `high`:

- On WebGL2 in Chromium, Firefox and WebKit, in CI. On WebGPU in Chromium wherever an adapter exists, skipped with a stated
  reason where it does not. The builder runs WebGPU on real hardware for PRs 2 and 3.
- The page starts without errors; canvas size, shadow map and ground shader match the table; going through every tier during
  a match raises no error.
- **Fairness:** with fog on, the same seed and the same tick, all tiers draw the same number of units, health bars and
  telegraphs, and tick 100 has the same state hash.

### On real hardware

Done by the builder, on an otherwise idle machine, with results in the PR. Each figure is the median of 3 alternating runs,
for both backends, at pixel ratios 1 and 2, without vsync unless stated.

| # | Measure | PR | Pass |
|---|---|---|---|
| 1 | High against `main` with Shadows High, sim paused, same seed and camera | 2 | under 0.1% of pixels differ; p50 and p95 within 5% |
| 2 | Each rung: p50 and p95 with 300 units, and in a large battle | 2 | each step saves 5% or more of p50 at one of the two ratios, or the rung goes |
| 3 | Combat effects on and off, in the same battle | 2 | under 2 ms of p50, or particles get a column in §1 |
| 4 | Medium at 1080p, ratio 1, on the 680M | 2 | p95 ≤ 16.7 ms. This does not prove the Iris Xe target |
| 5 | Low without MSAA | 2 | recorded only |
| 6 | Health bars at Low, farthest zoom, 1080p | 2 | a person tells full, half and nearly dead apart in 20 of 20 screenshots |
| 7 | Longest frame in the 2 s after each kind of step | 3 | ≤ 50 ms, or it is compiled ahead, or that step leaves Auto |
| 8 | Display pace while loading, 5 cold and 5 warm starts in each of 3 browsers | 3 | within 1 ms of the real one, or not used |
| 9 | Overloaded GPU (large window, ratio 3), vsync on | 3 | settles within 45 s; no step in the next 10 min; CPU time stays under budget, or the CPU rule goes |
| 10 | 10 min of play that fits the budget, vsync on | 3 | no step |
| 11 | CPU time of the controller | 3 | under 0.05 ms a frame |
| 12 | Reading the name through WebGL | 4 | under 50 ms, first frame not measurably later |

The Iris Xe and Mac targets of ADR-0015 stay open until someone runs rows 2, 4, 7 and 9 on such machines.

## Revisit when

- GPU timers work in most sessions: allow a step up during a match.
- Bloom or another costly effect lands: add its column, order the rungs again from measurements, and define Ultra.
- Playtest logs show more than 20% of matches with a step in the first minute: the start is wrong, so consider the
  micro-benchmark or a better table.
- A menu exists before the match: the micro-benchmark becomes cheap.
- Players on 120 Hz or faster screens ask for it: let them choose a frame-rate goal.
