# ADR-0040: Graphics quality tiers as one ladder, stepped down by frame pace

- **Status:** Accepted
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

   ADR-0007 has its own tier table. It differs from ADR-0015 (render scale 0.9 on Medium) and from the code: at most 1,000
   particles and no MSAA on Low, where the code has pools of 1,456 and 4× MSAA for everyone.

2. **A 60 Hz screen hides headroom.** Frames arrive every 16.7 ms whether the GPU needs 3 ms or 15. So "p90 < 11 ms" can
   never be true there.
3. **The smoothed frame time that ADR-0024 wants the controller to read is the wrong signal.** `FrameStats` computes it from
   `frameMs`, which is CPU time without the GPU. The F3 graph draws `frameMs` too, so it can look green at 20 fps. The
   interval between frames is what the player sees.

`AutoShadows` also has three faults that a wider ladder would make worse:

- **It can miss a real gain.** It compares p90 before and after. With vsync, p90 takes few values: when GPU time falls from 32
  to 19 ms on a 60 Hz screen, the game goes from 31 to 53 fps, but p90 stays at 33.3 ms. Shadows then come back. It also
  counts any change of 5% as help, a slowdown included.
- **It mixes old frames in.** Below 24 fps its 120 frames reach back past the 5 s wait, into the previous level.
- **Its 3 s timer runs on in a hidden tab,** so it can step on the first frame after the return.

## Decision

**We will put the quality settings that exist on one ladder. Three of its rungs are the tiers Low, Medium and High. Auto
starts where today's game starts and steps down when frames arrive too slowly. During a match it goes back up only when
stepping down gained nothing.**

### 1. The ladder

| Rung | Tier | Pixel ratio, at most | Ground | Shadows |
|---|---|---|---|---|
| 0 | **High** | 2 | full | 2048 |
| 1 | | 2 | lite | 1024 |
| 2 | **Medium** | 1.5 | lite | 1024 |
| 3 | | 1 | lite | 1024 |
| 4 | **Low** | 1 | lite | off, soft discs |
| 5 | provisional | 0.75 | lite | off, soft discs |

- **High is what a machine with a GPU on today's name list draws.** Rung 1 is what every other GPU draws today.
- **The order** gives up decoration first, because sharpness is what a player reads units by. Among the rest, the step
  without a compile comes first. **The order was to be final only after PR 2** had measured the pixel ratio, shadows on and off,
  and combat effects, at ratio 2. The figures confirm it (see Verification).
- The drawn ratio is `min(devicePixelRatio, cap)`. **A rung that changes nothing on this screen is skipped.** At ratio 1
  that leaves rungs 0, 1 and 4.
- **Rung 5 does not ship yet.** It is added below Low, and becomes Low, only if the readability check passes, it saves 5% or
  more, and the project owner approves screenshots (see §7).
- **Particles are the same at every tier.** This overrides both ADRs. The pools are fixed and fit ADR-0015's limit for Low,
  and thinner smoke would show more of the units behind it. The particle tokens stay unread.
- **MSAA stays at 4× everywhere.** This overrides ADR-0007. Turning it off needs a reload and makes edges flicker. The
  builder measures what it would save on Low; 2 ms or more reopens this.
- **Medium caps the ratio at 1.5.** This overrides ADR-0007's scale of 0.9, which would blur an ordinary screen.
- **There is no Ultra yet.** At a pixel ratio of 2 or less, nothing in the code would make it look better than High. The
  roadmap is changed to match; the art tokens keep the name.
- **Later work, not in this ADR:** bloom, tilt-shift, ambient occlusion, terrain LOD, a tier bias for model LOD, more shadow
  cascades, half-size textures, a 30 fps battery saver. Each becomes a column of this table when it exists.

The table is data, in one pure module, `render/quality.ts`. One function applies a rung, at the start of a frame and before
drawing, so that a resized canvas is never shown empty. It also runs when the pixel ratio changes. Today nothing does: the
resize handler sets no pixel ratio. A `matchMedia` resolution listener, made again after each change, catches a move to a
screen with another ratio, even when the window keeps its size.

### 2. Where Auto starts

| What the GPU says | Start |
|---|---|
| Software renderer (`swiftshader`, `llvmpipe`, …, or WebGPU's `isFallbackAdapter`) | the lowest rung that ships |
| A name on today's list: NVIDIA, Radeon RX or Pro, Arc A-series, Apple Pro, Max or Ultra | rung 0 |
| Anything else, **including no name at all** | rung 1 |

So on its first match, no real GPU gets less than it does today. The list also matches old and slow NVIDIA chips. They
start at High, as today, and step down.

**The rung is remembered.** Auto saves it at every change in `localStorage` (`faultline.quality.v1`, with the GPU name, the
backend and the match).

- **The next match starts at the saved rung.** A reload into the same match keeps its rung too.
- **After a match of 10 minutes or more without a step down, the next one tries one rung higher,** but never above the start
  table. Shorter matches do not count.
- **If the trial fails,** meaning that Auto has to step down from it, the next trial waits for 5 such matches.

**No micro-benchmark in the first version.** ADR-0015 wants one "during the menu", but the page boots straight into a match.
A benchmark would delay the first frame by 1.5 to 2 s, out of a 4 s warm budget, while shaders compile and the map is
built, so it would also measure the wrong thing.

### 3. When Auto steps

One controller, `AutoQuality`, replaces `AutoShadows`. Two controllers reading the same signal would undo each other's work.

- **Signal:** the time between drawn frames, from the timestamps that `requestAnimationFrame` passes in, over the last 2 s
  *of time*. The controller keeps its own samples and clears them at every step.
- **Pace:** the display's own frame time. It is the fast end (p10) of the intervals while the page loads, before anything is
  drawn. With fewer than 20 samples it is taken as 16.7 ms. It is capped at 34 ms, lowered during play when p10 is faster,
  and dropped when the window changes screen. The page notices that only when the pixel ratio changes too. Between screens of
  the same ratio but another refresh rate, the gain rule has to do.
- **Trigger:** p90 over 18 ms (or 1.1 × the pace, if more) **and** the mean over 17.5 ms (or 1.05 × the pace, if more), for
  3 s. Then Auto goes one rung down and judges nothing for 5 s, while buffers and shaders settle. Without the mean, a 144 Hz
  screen would step at 67 fps, because its frames come in multiples of 6.9 ms.
- **Very slow:** when p90 is over 40 ms, Auto goes to the next tier whose picture differs on this screen. From High to Low
  that takes about 16 s, instead of about 32 s.
- **Gain:** a step helped if the *mean* interval fell by 5% or more since the run of steps began. Then the run ends, and any
  further step starts a new one. If the mean is still within 5% after two steps, or at the last rung, quality was not the
  cause, and Auto returns to where the run began. If the mean got slower by more than that, the load grew: Auto stays, and
  the run ends.
- **Returns:** after the first return, Auto steps again only for a mean 10% slower than the one it returned with. After a
  second run without gain it returns and holds until the match ends.
- **Never during a big moment:** a step waits while a power's telegraph is drawn and for 3 s after, but for 10 s at most.

**What keeps it from flapping** is the limit on returns, not the ladder alone. Apart from those two returns, Auto never steps
up during a match. Trying a higher rung would be a guess, because the screen hides headroom. An RTS also gets heavier as it
goes on: a calm minute would raise the quality just before the next battle.

**The numbers, reconciled.** ADR-0015's p90 and 3 s stay, with the mean beside them. EXPERIENCE's p95 over 5 s reacts later
and to rarer spikes. Both step-up rules go, and §1 replaces both orders. "Never mid-ultimate" stays.

**If turning shadows off cannot be made short enough** (Verification, row 7), Auto uses only rungs 0 to 3 during a match. If
rung 3 is still too slow, it saves rung 4 for the next match, whose loading hides the compile. Low by hand still applies at
once.

### 4. What must not cause a step

| Case | What Auto does |
|---|---|
| Tab hidden (`visibilitychange`) | Drops its samples and waits 5 s again |
| A gap over 250 ms, as in a throttled tab | The same, but only if the mean before it was under 250 ms. Otherwise the machine really is that slow |
| Loading, first frames | The 5 s wait starts at the first drawn frame |
| Models arriving after the start | Compiled ahead already. One spike cannot hold the mean up for 3 s |
| Catch-up after a reconnect, replay seek | Not called, since nothing is drawn. Samples dropped and 5 s of wait afterwards |
| 50 Hz screen or 30 fps battery saver | The pace raises the limits: at 34 ms, p90 may reach 37.4 ms |
| A 30 fps cap that starts mid-match | At most two steps, then the return |
| 90 to 144 Hz screen | The limits stay as for 60 Hz. 60 fps is the goal; a player who wants more picks a lower tier |
| Slow sim | Not an input. The sim runs in a worker and cannot delay a frame directly |
| Slow main thread | Not told apart. If lower quality does not help, Auto returns |
| Resized window, another screen, or a manual change | Samples dropped, 5 s of wait |
| Benchmark, or a fixed tier | Auto is off |

### 5. Settings

- **Quality: Auto (recommended), Low, Medium, High.** Saved as `quality` in `faultline.settings.v1`; missing or unknown means
  Auto. It applies at once.
- **Under Auto the panel says where it stands,** such as "Auto · now Medium", with a **Try again** button beside it. The button
  forgets the saved rung and the returns, and starts again from §2's table. A button is needed because choosing Auto again in
  a list fires no event.
- **Shadows stays, as an override.** Its `auto` value is shown as "Match quality" and follows the ladder. Off, Low and
  "High + ground detail" replace the ground and shadow columns in every rung, and rungs that are then the same are skipped.
  So Low with Shadows High is ratio 1 with full ground and shadows. Choices already saved keep their meaning.
- **A fixed tier is never changed by the game,** however slow it gets.
- **`?quality=low|med|high|auto`** overrides the setting for one page load and is not saved. Tests and benchmarks use it.
  `?bench=` without it means `med`, as ADR-0015 says.

### 6. What is shown and recorded

The F3 panel gains these lines, and its graph shows intervals instead of CPU time:

```text
frame     mean 16.7  p90 17.0  p95 18.1 ms   cpu p95 5.2 ms
quality   auto · med (rung 2 of 4) · ratio 1.5 of 2 · shadows 1024 · ground lite
judge     p90 17.0 / 18.4, mean 16.7 / 17.5 ms · display 16.7 ms
last step ratio 2 → 1.5, mean 26.1 → 16.7 ms, 40 s ago
gpu       amd rdna-2
```

When Auto is holding back, `judge` says why: `waiting`, `telegraph`, `returned`, `held`.

The local log's 30 s `perf` event gains the intervals and the shadow level in PR 1. From PR 2, `tier` is the real one; a rung
between two tiers takes the name of the lower one. From PR 3, `perf` also has `tierChanges` (ADR-0018). A change of the
setting is logged. The export never holds the GPU's name. **Nothing is sent:** the log leaves the browser only when the
player exports it, as today.

### 7. Fairness

**No tier may change what a player can know.** The tier code may set the pixel ratio, the shadow map and the ground shader,
and nothing else. It gets a rung, and one flag that says a telegraph is on screen.

- **That flag comes from the fog-filtered match state** (`shownState` in `game.ts`), both for the hold and for the F3 panel.
  From the unfiltered state it would reveal an enemy power hidden by fog.
- Fog, unit visibility, health bars, selection, telegraphs, capture rings, the camera and view distance do not read the
  tier. Both ground shaders show the same cliffs, ramps, layers and fog. The HUD and minimap are not in the 3D canvas and
  stay sharp.
- Units hidden by fog cast neither a shadow nor a disc. This is tested today.
- **The sim is not touched.** It runs in the worker, which is not told the tier. No `SIM_VERSION`, protocol or content
  change.

**Low stops at ratio 1 because of the health bars.** Calculated height of an infantry bar's fill at the farthest zoom, in
pixels:

| Window height | Ratio 1, centre / top edge | Ratio 0.75, centre / top edge |
|---|---|---|
| 1080 px | 1.05 / 0.62 | 0.78 / 0.46 |
| 768 px | 0.74 / 0.44 | 0.56 / 0.33 |

The bars do not change per tier, or tiers would differ in what they show.

### 8. Order of work

| PR | What | Risk |
|---|---|---|
| 1 | Honest numbers: intervals in the F3 panel, the log and the export, and the shadow level in the log | none visible |
| 2 | The table, the Quality setting, `?quality`, the pixel-ratio listener, the real `tier`, browser tests, and measurements 1 to 7. Auto still means today's `AutoShadows` | low |
| 3 | `AutoQuality` replaces `AutoShadows`: pace, saved rung, "Try again", the other ground shader compiled ahead | the real change |
| 4 | Only when logs show that strong GPUs start too low: read the GPU's name through a throwaway WebGL2 context when WebGPU's answer is vague, as in "amd rdna-2". It may only raise the start | start time |

**If the controller proves hard to get right, we stop after PR 2** and give `AutoShadows` only the gain rule of §3.

PR 2 points the tier tables in ADR-0007, ADR-0015 and EXPERIENCE §7 here. PR 3 does the same for the adaptation rules in
ADR-0015, ADR-0024 §1 and EXPERIENCE §7.

### 9. For the project owner

Two choices are the owner's. Until they are answered, the work goes on as assumed.

- **The 0.75 rung:** assumed no. The owner sees screenshots first.
- **60 fps as the goal on 120 and 144 Hz screens:** assumed yes.

## Alternatives considered

1. **A manual setting only.** The simplest, and PR 2 alone delivers it. *Rejected as the end state because* most players
   never open the settings, as ADR-0015 says, and because Auto for shadows exists already.
2. **Dynamic resolution only,** changing the pixel ratio continuously. No compiles, and it helps every GPU-bound scene.
   *Rejected because* it blurs units to save decoration: the full ground shader alone costs about 5 ms. It also reallocates
   every frame buffer at each change, and it needs to see headroom, which vsync hides.
3. **Keep `AutoShadows` and add a second controller for resolution.** *Rejected because* both would react to the same slow
   frames, and neither could tell whose step helped.
4. **Step up during a match by trial, waiting longer after each failure.** *Rejected because* each failed trial is seen
   twice, going up and coming down, and trials would succeed in calm minutes and fail in battles.
5. **Judge by GPU timers.** They show headroom even with vsync, and three.js supports them on both backends. *Deferred
   because* many browsers and drivers do not offer them, so the interval rule is needed anyway.
6. **Tell a slow CPU from a slow GPU by CPU time.** *Rejected because* waiting for the GPU can show up as CPU time, and the
   gain rule already covers a slow CPU.
7. **The micro-benchmark now.** *Rejected for the first version,* see §2.
8. **A large table of GPU names.** *Rejected because* it needs constant care and is useless where the name is hidden.
9. **Four tiers now, with Ultra as an unlimited pixel ratio and a 4096 shadow map.** *Rejected for now because* most screens
   would show no sharper picture, its cost is unknown, and Ultra would change meaning when bloom arrives.

## Consequences

**Positive**

- A slow GPU gets a playable game without the player doing anything, also when shadows are not the cause.
- On its first match, no real GPU starts with less than it does today.
- One table answers "what does Medium mean?", and one controller answers "why did it change?".
- The panel and the log stop hiding GPU time.

**Negative / costs**

- A slow machine still plays the first 8 to 32 s of its first match slowly, and sees the picture change in steps.
- Something that slows the computer for a few seconds can lower quality for that match and the next. The way back is a long
  match without a step, "Try again", or choosing a tier.
- When two steps gain nothing, the steps below them are never tried. On a high-density screen that can leave shadows on
  although they were the cause.
- Turning shadows off or on compiles every lit shader. This happens today too, and takes 50 to 117 ms.
- A strong GPU with a hidden name stays at rung 1 until the player picks High, as today.
- Players on 120 and 144 Hz screens get no help from Auto above 60 fps.

## Verification

### Known, assumed, still to measure

- **Known,** from the code or the PRs: everything under Context that is not marked as calculated.
- **Assumed:** that a lower pixel ratio saves enough to deserve its rungs; that the mean interval follows GPU time under vsync,
  as it does when the browser queues frames; that loading leaves the main thread free enough to measure the pace; what each
  browser says about the GPU. MDN only promises that WebGPU's fields may be empty and differ by browser, and that Firefox can
  hide the WebGL name.
- **Not known:** anything about Iris Xe, a discrete GPU, or a Mac. All figures come from one 680M.

### Unit tests (pure, no renderer)

`AutoQuality` is fed timestamps and a clock. Besides one test per row of §4, the tests cover:

- **Gain:** at 60 Hz with frames of 16.7 and 33.3 ms mixed, GPU time falling from 32 to 19 ms stays down. Load that grows
  during the steps causes no return. A pace of 20 or 33.3 ms that was not measured returns.
- **Returns:** a 30 fps cap mid-match takes at most two steps, then returns. Over 10,000 random paces there are never more
  than two returns, and no other step up.
- **Trigger:** no step at 65 fps or more on 90, 100 and 144 Hz screens. One rung at a time, and a whole tier above 40 ms, also
  where Medium looks like the current rung.
- **Samples:** cleared at a step, checked at 10 fps. The telegraph hold and its 10 s limit.
- **Ladder:** skipped rungs at ratios 1, 1.25 and 2, and with each fixed Shadows value.
- **Saved rung:** a reload within one match; several short matches in a row; a trial after a long match; 5 matches of wait
  after a failed trial; "Try again"; broken or missing storage; old settings files.

The existing `AutoShadows` tests move over, except where the gain rule changes what is right.

### Browser tests

In `tests/determinism-e2e`, for `low`, `med` and `high`:

- On WebGL2 in Chromium, Firefox and WebKit, in CI. On WebGPU in Chromium wherever an adapter exists, skipped with a stated
  reason where it does not. The builder runs WebGPU on real hardware for PRs 2 and 3.
- The page starts without errors; canvas size, shadow map and ground shader match the table; going through every tier during
  a match raises no error.
- **Fairness:** with fog on, the same seed and the same tick, all tiers draw the same number of units, health bars and
  telegraphs, and tick 100 has the same state hash.

### On real hardware

Done by the builder, on an otherwise idle machine, with results in the PR. Each time is the median of 3 alternating runs, for
both backends, at pixel ratios 1 and 2, without vsync unless stated.

| # | Measure | PR | Pass |
|---|---|---|---|
| 1 | High against `main` with Shadows High, sim paused, same seed and camera | 2 | under 0.1% of pixels differ; p50 and p95 within 5% |
| 2 | Each rung, 0.75 included: p50 and p95 with 300 units, and in a large battle | 2 | each step saves 5% or more of p50 at one of the two ratios, or the rung goes |
| 3 | Combat effects on and off, in the same battle | 2 | under 2 ms of p50, or particles get a column in §1 |
| 4 | Medium at 1080p, ratio 1, on the 680M | 2 | p95 ≤ 16.7 ms. This does not prove the Iris Xe target |
| 5 | Low without MSAA | 2 | recorded only |
| 6 | Reading health bars at the farthest zoom, at 0.75 against rung 4 as the control: 1080 and 768 px high windows, centre and top edge, all biomes and colour-blind palettes; full, half or nearly dead, friend or foe, infantry or vehicle | 2 | a person makes no more mistakes than on the control, or 0.75 does not ship |
| 7 | Longest frame in the 2 s after each kind of step, both ways | 2 | ≤ 50 ms, or it is compiled ahead, or that step leaves Auto during a match (§3) |
| 8 | Pace while loading and after 5 min of play, 5 cold and 5 warm starts in each of 3 browsers | 3 | within 1 ms of the real one, or the pace is not used |
| 9 | Overloaded GPU (large window, ratio 3), vsync on | 3 | settles within 45 s; no step in the next 10 min; the mean follows the GPU's load |
| 10 | 10 min of play that fits the limits, vsync on | 3 | no step |
| 11 | A real battery saver switched on mid-match | 3 | at most two steps, then the return; no step after |
| 12 | CPU time of the controller | 3 | under 0.05 ms a frame |
| 13 | Reading the name through WebGL | 4 | under 50 ms, first frame not measurably later |

The Iris Xe and Mac targets of ADR-0015 stay open until someone runs rows 2, 4, 7 and 9 on such machines.

### Results of rows 1 to 7 (2026-12-25)

Measured on the Radeon 680M in Chromium, as the median of 3 runs. Battle frames, p50 / p95 in ms:

| Rung | WebGL2, ratio 1 | WebGL2, ratio 2 | WebGPU, ratio 1 | WebGPU, ratio 2 |
|---|---|---|---|---|
| 0, High | 15.0 / 32.0 | 54.3 / 68.8 | 13.4 / 16.7 | 46.0 / 72.7 |
| 1 | 9.7 / 12.9 | 31.5 / 51.8 | 8.1 / 11.1 | 27.4 / 33.9 |
| 2, Medium | as rung 1 | 19.2 / 34.3 | as rung 1 | 15.4 / 32.6 |
| 3 | as rung 1 | 10.8 / 14.1 | as rung 1 | 8.8 / 11.7 |
| 4, Low | 7.1 / 11.9 | 8.0 / 11.8 | 6.0 / 11.1 | 6.5 / 12.0 |
| 5, not shipped | 4.5 / 8.3 | 5.0 / 9.4 | 3.6 / 7.0 | 4.2 / 7.9 |

| Row | Result | What follows |
|---|---|---|
| 1 | No pixel differs from `main`. One timing cell was outside 5%, with this branch the faster | pass |
| 2 | Every step saves more than 5% at ratio 2 | **the order of §1 is final** |
| 3 | Under 2 ms except High on WebGL2 at ratio 2: 2.0 to 3.3 ms of about 54, in noisy runs | a miss in one cell. Particles stay the same at every tier: that cell needs a lower ratio, not less smoke |
| 4 | Medium at 1080p and ratio 1 holds 60 fps: p95 16.7 ms | pass |
| 5 | Low without MSAA saves 2.5 to 3.3 ms on WebGL2 and 1.4 to 1.8 ms on WebGPU | **over the 2 ms that reopens MSAA in §1.** It stays at 4× until a separate decision, because Low already fits the budget here |
| 6 | Pictures only; no person was tested. At 768 px and the top edge health bars are faint at ratio 1 and fainter at 0.75 | rung 5 does not ship |
| 7 | With vsync, turning shadows off takes 50 to 100 ms and on up to 117 ms. Ratio steps add nothing clear | **a miss: in PR 3 Auto uses only rungs 0 to 3 during a match (§3)**, unless the compile is moved ahead |

Row 7 without vsync shows 0.7 to 3 s on WebGL2, also for a step that compiles nothing. That is the browser's queue of waiting
frames, not the step, so the vsync figures count. At ratio 2, rung 0 has frames of over 100 ms without any step.

## Revisit when

- GPU timers work in most sessions: allow a step up during a match.
- Bloom or another costly effect lands: add its column, order the rungs again from measurements, and define Ultra.
- Playtest logs show more than 20% of matches with a step in the first minute: the start is wrong, so consider the
  micro-benchmark or a better table.
- A menu exists before the match: the micro-benchmark becomes cheap.
- Players on 120 Hz or faster screens ask for it: let them choose a frame-rate goal.
