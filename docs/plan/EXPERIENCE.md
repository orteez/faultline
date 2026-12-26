# Faultline — "Best Browser Game Experience" Spec

The bar: click a link, be fighting on reshaped terrain inside a minute, never feel the browser. Each section ends in testable requirements; KPIs in §10 are release gates from v0.6 ([ROADMAP](./ROADMAP.md)).
Related: [review](../design/review.md) · [ADR-0006](../adr/0006-sim-worker-and-render-bridge.md) · [ADR-0015](../adr/0015-performance-budgets-quality-tiers.md) · [ADR-0016](../adr/0016-asset-pipeline-progressive-loading.md)

## 1. Instant-play funnel (timing budget)

Reference device: 2020 laptop (Iris Xe / Ryzen 4000 iGPU), 20 Mbps, 40 ms RTT, cold cache.

| Step | What happens | Budget (cold) | Budget (warm/PWA) | Technique |
|---|---|---|---|---|
| Click link → first paint | HTML + critical CSS, animated logo | ≤ 1.0 s | ≤ 0.3 s | Inline critical CSS, preconnect CDN, no framework on shell |
| → Menu interactive (TTI) | Shell JS < 200 KB gz; "Play" button live | ≤ 3.0 s | ≤ 0.8 s | Code-split; three/sim lazy; service worker |
| Click Play → in match | Download tier-0 pack (≤ 10 MB total incl. shell), sim worker boot, pipeline warmup, map gen | ≤ 12 s | ≤ 4 s | Parallel fetch while player picks leader; KTX2/Draco; streaming terrain textures; warmup behind loading tips |
| → First fight | Starting squad + base, scripted early contact | ≤ 90 s match time | — | Map design, GDD pacing |
| Total click → controlling units | | **≤ 15 s** | **≤ 5 s** | |

Rules: no account wall, no cookie wall beyond required consent, no download before the player chooses to play (menu is preloading in idle time), remaining assets (< 40 MB total) stream in during the match by priority (own faction > enemy faction > other biomes).

## 2. First-time user flow

| Minute | Experience | Teaches | Success signal |
|---|---|---|---|
| 0:00 | Detects new player → "Play" starts **tutorial-as-first-match** (no menu detour); skip available | — | — |
| 0:00–0:45 | Camera & select: pan to your squad, box select, right-click move to glowing marker | camera, select, move | moved squad to marker |
| 0:45–1:30 | Fill two sockets (Extractor, Barracks); income ticker animates | pads, Supply | 2 sockets filled |
| 1:30–2:30 | Dozer raises ground under your squad; enemy squad attacks uphill; "High ground: +20% range" pops | terraform, height | first fight won from high ground |
| 2:30–3:30 | Leader power unlocks (Terra: Raise Ridge) blocking an incoming push | LP, powers, CE | power cast |
| 3:30–5:00 | Control group binding prompt; push to an enemy base with a telegraphed ultimate | control groups, ultimates | base destroyed → victory |
| 5:00 | Victory screen → "Play vs AI (Easy)" / "Play online" / "Watch your replay" | | ≥ 80% continue |

Principles: one new concept per 30–45 s; teach by doing, max 12 words per hint; hints contextual thereafter (first time you're shot from high ground, etc.); hint system off-able; non-RTS testers in every v0.2+ playtest.

## 3. Controls

| Area | Default (mouse + keyboard) | Notes |
|---|---|---|
| Camera | WASD / arrows / edge pan / MMB drag; wheel zoom (3 snap levels + smooth); `Q`/`E` 45° rotate snaps (off by default); `Space` jump to last event; `F1–F4` saved camera spots | Pitch fixed per zoom level for height readability |
| Selection | click, box drag, shift add/remove, ctrl+click (double-click) select all of type on screen, `Tab` cycle subgroups | Squads select as one |
| Control groups | ctrl+1–9 set, shift+1–9 add, 1–9 recall, double-tap centers; `` ` `` selects all army | Persist through unit death |
| Orders | right-click smart (move/attack/capture/repair); `A` attack-move, `S` stop, `H` hold, `P` patrol | Immediate local ack: marker + voice bark |
| Terraform | Dozer: `R` raise, `L` lower, `M` ramp; ghost preview shows cost + validity; drag for line | Ghost must match sim result 100% |
| Powers | `Z X C` powers, `V` ultimate; **smart-cast** default (cast on press at cursor), quick-cast with indicator and classic (press → click) selectable per power | Range/area indicator always |
| Building | `B` opens socket menu on selected hub; grid hotkeys (QWER/ASDF/ZXCV) option | |
| Rebind | Every action rebindable, conflicts flagged, presets: Default, Grid, Left-handed; import/export JSON | Settings sync with account |
| Tablet (v0.6 stretch) | tap select, drag box, two-finger pan/zoom, long-press = context radial, power bar on screen edge | ≥ 10" only |
| Controller (v0.6 stretch) | virtual cursor + radial menus (Steam Deck browser) | |
| Phone | Not supported for play; shows "watch replays" + "play on desktop" handoff link | |

## 4. Feel / juice checklist (terraform & destruction)

| # | Item | Budget/constraint |
|---|---|---|
| J1 | Terraform ghost snaps to cells, previews result height, cost, and red flash + reason on rejection | 0 frames latency (main thread) |
| J2 | Raise/lower animates over the 6 s action, not a pop: ground rises with dirt cascade | Render-side tween between sim states |
| J3 | Dirt chunks (pooled GPU particles), dust cloud lingers ~1.5 s | ≤ 2k particles low tier |
| J4 | Exposed cliffs show colored strata per height level; fresh earth darker for ~60 s | Shader, no textures |
| J5 | Deep, layered SFX: low thump + debris + tail; pitch varies by delta and material | ≤ 4 voices per edit |
| J6 | Camera micro-shake scaled by distance and magnitude; off with reduced motion | |
| J7 | Craters from artillery: impact flash, decal, chunk ejecta, scorch fade | |
| J8 | Bridge/prop destruction: pre-fractured meshes, physics-lite debris (render-only, non-sim) | Debris never affects sim |
| J9 | Ultimates: 3 s ground telegraph in leader color, audio swell, full-screen moment ≤ 1 s, health bars always on top | Never hide HP bars |
| J10 | Disasters: environmental warning (clouds, glow, cracks) + HUD timer + minimap overlay | Visible to all equally |
| J11 | Hit-stop on super-unit kills / base destruction (render 60–80 ms slow) | Render-only |
| J12 | Supply crate pops from crystal destruction with magnetized pickup sparkle | |

## 5. Accessibility checklist

| Item | Requirement | Milestone |
|---|---|---|
| Colorblind team palettes | Deuteranopia/protanopia/tritanopia presets + "own = blue, enemy = red" mode; shape/outline cues besides color | v0.2 (basic), v0.6 |
| UI scale | 75–200%, minimap scale separately | v0.2 |
| Text | min 14 px at 100%; high-contrast option; dyslexia-friendly font option | v0.6 |
| Reduced motion | disables shake, hit-stop, tilt-shift, flashes > 3 Hz | v0.1 (shake), v0.6 |
| Subtitles | all VO and important SFX cues ("Ultimate incoming — north"), speaker label, size options | v0.6 |
| Audio | separate sliders (master/music/SFX/VO/UI), mono option, visual sound indicators for off-screen events | v0.6 |
| Input | full rebind, hold-vs-toggle, adjustable edge-pan speed or off, one-handed preset | v0.2–v0.6 |
| Game speed | vs AI: 0.5×–1× speed and pause; tutorial pausable | v0.4 |
| Screen reader | menus/settings navigable with keyboard + ARIA; in-match not required | v0.6 |
| Photosensitivity | flash limiter on ultimates/explosions | v0.6 |

## 6. Network experience

| Situation | Player sees | Mechanism ([ADR-0010](../adr/0010-netcode-transport-relay.md)) |
|---|---|---|
| Normal | Nothing; ping in corner (optional) | Adaptive input delay 3–8 ticks; local acks hide delay |
| RTT spike | Subtle "connection" icon; input delay grows smoothly | Server-stamped delay change |
| Peer stall 0.5–3 s | Game keeps rendering (interpolation, ambient), units ease to halt; small "waiting for Alex…" | Lockstep stall; no frozen frame |
| Peer silent 3–10 s | A line for that player, next to the AI badges and not a banner: "Alex lost connection — AI takes over in 7 s" | Relay repeats `playerQuiet` ([ADR-0038](../adr/0038-tell-players-when-another-player-goes-silent.md)) |
| Peer silent ≥ 10 s | "AI is commanding Alex's army" badge on that player; match resumes | AI takeover (hold & defend profile, review R33) |
| Peer returns | "Alex is back" toast; control returns at next turn | Rebuild from the turn log ([ADR-0034](../adr/0034-rebuild-online-resumes-from-tick-0.md)) |
| Your first connection drops | "Could not reach the match server yet. Trying again…" with "Back to the game"; retried for up to 60 s, then "Could not reach the match server." | The same ticket claims the seat again ([ADR-0037](../adr/0037-retry-a-first-connection-until-the-client-speaks.md)) |
| You disconnect | Full-screen "Reconnecting…" with progress; auto-retry with backoff; with the page still open, the running match is kept and only the missed turns are sent (control ≤ 1 s after the connection is back; measured ≤ 0.7 s); after a reload, the match is rebuilt from its turn log (target ≤ 10 s) | [ADR-0036](../adr/0036-keep-the-running-sim-across-a-socket-drop.md), [ADR-0034](../adr/0034-rebuild-online-resumes-from-tick-0.md) |
| Tab hidden | Sim keeps running in worker; on return, catch-up fast-forward with "Catching up" shimmer | [ADR-0006](../adr/0006-sim-worker-and-render-bridge.md) |
| Desync | "Match out of sync — saving report" then both resolve from host-agnostic re-sim if possible; otherwise match voided (no rank loss) | [ADR-0014](../adr/0014-replays-snapshots-reconnect.md) |
| Leaver (ranked) | ≥ 180 s absent = forfeit; remaining team continues with AI ally | |

## 7. Performance UX

| Item | Requirement |
|---|---|
| Quality auto-tier | First launch: GPU adapter info + 2 s micro-benchmark during loading → low/med/high/ultra. Runtime: if p95 frame > 18 ms for 5 s, step down (particles → shadows → resolution scale → terrain LOD); step up after 60 s headroom. Never changes mid-ultimate. User override persists. The tiers and their order are now in [ADR-0040](../adr/0040-graphics-quality-tiers-one-ladder.md). |
| No shader hitches | All pipelines/programs from CI-generated warmup list compiled during loading/tutorial intro; WebGPU async pipeline creation; KPI: 0 frames > 50 ms attributable to compile |
| Memory | ≤ 1 GB tab (Safari/iOS kill threshold); texture budget per tier |
| Loading | Real progress bar (bytes + compile steps), gameplay tips, leader art; cancelable |
| Frame pacing | rAF-driven render with interpolation; sim never on main thread; UI updates throttled to 10 Hz for numbers |
| Thermal/battery | "Battery saver" tier: 30 fps cap, auto-suggested on battery |
| Safari | WebGL2 default until WebGPU parity verified; audio unlock on first gesture; tested weekly |

## 8. Sharing & social

| Feature | Spec | Milestone |
|---|---|---|
| Replay links | `faultline.gg/r/<id>` opens replay in-browser, no account; loads matching sim build lazily ([ADR-0013](../adr/0013-versioning-and-release.md)) | v0.3 |
| Clips | Mark moment (`F8`) or auto-highlights (ultimates, big terraforms, base kills); export 15–30 s WebM via WebCodecs from replay re-render (not screen capture) | v0.6 |
| Spectate | replay viewer reused; live spectate with 2-min delay for ranked | v0.6 |
| Invite | lobby link copy; portal-native invite where available | v0.3 |
| Embeds | Open Graph card with map thumbnail + leaders for replay links | v0.6 |

## 9. Store / portal readiness

| Constraint | itch.io | CrazyGames | Poki | Our answer |
|---|---|---|---|---|
| Hosting | iframe, no COOP/COEP control | iframe, SDK required | iframe, SDK required, strict review | postMessage render bridge path ([ADR-0006](../adr/0006-sim-worker-and-render-bridge.md)) |
| Initial download | flexible | small initial load expected (~≤ 20–50 MB, faster is ranked better) | very small initial bundle strongly preferred | shell < 200 KB gz, first match < 10 MB |
| Ads | none | SDK midgame/rewarded at natural breaks | SDK commercial breaks | between matches only, never in-match; ads disabled in ranked |
| Accounts | optional | portal user SDK | no external login prompts | guest-first; portal ID adapter |
| External links | allowed | restricted | restricted | portal build flag hides outbound links |
| Mobile traffic | low | high | high | tablet support + graceful phone message |
| Gameplay start | — | fast to gameplay | must reach gameplay quickly | tutorial-as-first-match, no menu wall |
| Multiplayer | ok | ok | ok w/ review | relay over WSS 443 only |

Portal adapter interface (`apps/client/src/platform`): `init`, `gameplayStart/Stop`, `commercialBreak`, `user`, `happyTime`, `loadingProgress`. Exact SDK requirements re-verified against current portal docs at v0.6 start.

## 10. KPIs

| KPI | Definition | Target (v0.6 open beta) | Target (v1.0) | Source |
|---|---|---|---|---|
| Time-to-menu (TTI) | link click → Play enabled, p75 | ≤ 3 s | ≤ 2.5 s | RUM |
| Time-to-control | Play click → units controllable, p75 cold | ≤ 15 s | ≤ 12 s | RUM |
| Time-to-first-fight | match start → first damage exchange, median | ≤ 90 s | ≤ 75 s | sim telemetry |
| Tutorial completion | % new players finishing first match | ≥ 75% | ≥ 80% | telemetry |
| D1 retention | % new players returning next day | ≥ 30% | ≥ 35% | telemetry |
| D7 retention | | ≥ 12% | ≥ 15% | telemetry |
| Matches per session | median | ≥ 2 | ≥ 2.5 | telemetry |
| p95 frame time | in-match, median hardware tier | ≤ 16.7 ms | ≤ 16.7 ms | RUM |
| Long frames | frames > 50 ms per match | ≤ 3 | ≤ 1 | RUM |
| Sim tick p95 | worker, 1v1 | ≤ 8 ms | ≤ 6 ms | RUM |
| Crash rate | sessions with uncaught error/context loss | < 0.5% | < 0.3% | error reporter |
| Desync rate | matches with hash mismatch | < 1/1,000 | < 1/2,000 | relay |
| Reconnect success | | ≥ 97% | ≥ 98% | relay |
| Stall share | % match time stalled | < 1% | < 0.5% | relay |
| MM queue p50 | ranked 1v1 | < 60 s | < 45 s | api |
| Leader balance | each leader win rate | 45–55% | 46–54% | telemetry |
