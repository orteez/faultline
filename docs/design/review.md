# Faultline GDD — Critical Review

Source: [gdd-source.md](./gdd-source.md). Reviewed 2026-12-16 against the locked decisions in the swarm brief.
Plan docs: [ROADMAP](../plan/ROADMAP.md) · [WORKSTREAMS](../plan/WORKSTREAMS.md) · [BACKLOG v0.1](../plan/BACKLOG-v0.1.md) · [EXPERIENCE](../plan/EXPERIENCE.md)

## 1. What is strong (keep)

| Strength | Why it matters | Protect it by |
|---|---|---|
| Risk-first roadmap ("is terraforming fun and fast?" answered first) | Kills the single biggest unknown before art/netcode spend | v0.1 exit gate in [ROADMAP](../plan/ROADMAP.md) is fun + perf, not features |
| Pre-placed base pads + no harvester micro | Removes the two most hostile RTS onboarding walls; makes 12–15 min feasible | Keep sockets fixed; tutorial teaches sockets in < 60 s |
| Data-driven powers built from 4–5 shared effects | 7th leader / new disaster = content task; balance tunable without code | [ADR-0012](../adr/0012-data-driven-content-effects.md), `packages/content` validator |
| Deterministic lockstep + command-only bandwidth | ~2 MB/match, tiny relay cost, replays nearly free | [ADR-0003](../adr/0003-deterministic-lockstep-simulation.md), [ADR-0004](../adr/0004-fixed-point-math-and-prng.md) |
| "Every terrain power has a counter" + telegraphed ultimates | Agency for the defender; spectator-friendly | Content validator requires `counter` + `telegraphTicks >= 60` for ultimates |
| Disasters spread terrain/flow-field work across warning window | Correct instinct: hide cost behind telegraph | [ADR-0009](../adr/0009-hierarchical-pathfinding-flow-fields.md) time-slicing |
| "Production-scale misses" section (float drift, background tabs, path spikes, map hacks, reconnect) | Already identifies most browser-RTS killers | Each formalized in an ADR below |
| Style target before asset production | Prevents art-scope creep | v0.2 gate includes signed-off style target |

## 2. Gaps and inconsistencies

Severity: **High** = blocks a milestone gate or causes broken multiplayer/perf; **Med** = degrades experience or balance materially; **Low** = polish/clarity.

### 2.1 Simulation, performance, determinism

| # | Issue | Sev | Resolution | Addressed by |
|---|---|---|---|---|
| R1 | Pop cap 80/player vs "200 units on screen": 3v3 = 480 pop, far above 200. Unit vs squad vs pop is undefined. | High | Pop = per-entity weight (infantry squad member 1, vehicle 3, air 3, super 10). Mode caps: 1v1 80, 2v2 60, 3v3 50 (300 total). Perf target: 400 sim entities + 200 rendered units visible at 60 fps on low tier; squads render as instanced members. | [ADR-0015](../adr/0015-performance-budgets-quality-tiers.md), [ADR-0005](../adr/0005-ecs-data-layout.md), content `modes.ts` |
| R2 | `allHubsConnected()` runs per edit and is O(map); Dozer spam × 6 players = frame-killer. | High | Maintain coarse chunk/region connectivity graph updated incrementally; full regional check only when a touched chunk's portal set changes. | [ADR-0008](../adr/0008-heightfield-terrain-and-terraform-transactions.md), [ADR-0009](../adr/0009-hierarchical-pathfinding-flow-fields.md) |
| R3 | Sample `applyTerraform` returns early mid-loop on a protected cell, leaving earlier cells mutated (partial apply, a desync if clients differ in order). | High | Two-phase transaction: validate all cells → write to scratch → connectivity check → commit or discard. Already implemented in scaffold `packages/sim`. | [ADR-0008](../adr/0008-heightfield-terrain-and-terraform-transactions.md), FL-010 |
| R4 | Sample uses `new Set` + iteration of chunk ids — insertion-order is fine, but the pattern invites Map/Set iteration over non-deterministic keys. | Med | Lint rule + code review: dirty sets are sorted typed arrays/bitsets; no `Object.keys` on numeric-ish keys in sim. | [ADR-0003](../adr/0003-deterministic-lockstep-simulation.md), FL-014 |
| R5 | 20 Hz sim on 120/144 Hz displays will judder without interpolation; input feels laggy at 150 ms + 50 ms tick. | High | Render interpolates between last two sim ticks; immediate local feedback (move markers, selection, command acks, "ghost" terraform preview) on main thread. | [ADR-0006](../adr/0006-sim-worker-and-render-bridge.md), [EXPERIENCE §3](../plan/EXPERIENCE.md) |
| R6 | SharedArrayBuffer requires COOP/COEP, which portals (itch, Poki, CrazyGames iframes) don't provide. | High | SAB when `crossOriginIsolated`, else transferable ArrayBuffer double-buffer via postMessage. Both paths in CI. | [ADR-0006](../adr/0006-sim-worker-and-render-bridge.md) |
| R7 | Disasters: "lean toward the winner's forward positions" requires reading sim state at schedule time — conflicts with "schedule fixed at match start". | Med | Schedule (time, event type, seed) fixed at start; *target selection* resolved deterministically at warning-start tick from sim state using the event's PRNG stream. Documented as such. | [ADR-0012](../adr/0012-data-driven-content-effects.md), [ADR-0004](../adr/0004-fixed-point-math-and-prng.md) |
| R8 | Disaster determinism vs reconnect: a reconnecting client mid-warning must reproduce in-flight time-sliced terrain/path rebuilds. | High | Pending terraform jobs, disaster state machine and PRNG stream positions are part of the snapshot and the state hash; reconnect test fast-forwards through an active volcano. | [ADR-0014](../adr/0014-replays-snapshots-reconnect.md), golden replay `disaster-reconnect` |
| R9 | Path rebuilds "over several ticks" — but rebuild *completion tick* must be deterministic (not wall-clock budgeted) or units diverge. | High | Time-slicing by fixed work units per tick (N cells/tick), never by elapsed ms. | [ADR-0009](../adr/0009-hierarchical-pathfinding-flow-fields.md) |
| R10 | Heightfield size, map dimensions and max chunk count never specified; memory/perf can't be budgeted. | Med | 1v1 maps 256×256 cells (512 m, 256 chunks); 3v3 up to 384×384. Budget in ADR-0015. | [ADR-0015](../adr/0015-performance-budgets-quality-tiers.md) |
| R11 | Lava, fire spread, flood fill are cellular processes — unbounded per-tick cost. | Med | Cap active cells per tick per process; deterministic queue order; disasters declare max cell budget in content. | [ADR-0012](../adr/0012-data-driven-content-effects.md) |

### 2.2 Netcode, backend, integrity

| # | Issue | Sev | Resolution | Addressed by |
|---|---|---|---|---|
| R12 | Stall policy undefined: lockstep freezes for everyone when one player lags; only "AI after 10 s" mentioned. | High | Relay is ordering authority: stamps turns; missing input = empty command set after adaptive delay. Client UX: soft-stall indicator at 0.5 s, "Waiting for X" at 3 s, AI takeover at 10 s with return-on-reconnect, vote-kick/forfeit at 60 s (ranked: auto-loss at 180 s). | [ADR-0010](../adr/0010-netcode-transport-relay.md), [EXPERIENCE §6](../plan/EXPERIENCE.md) |
| R13 | Fixed 3-tick input delay ignores RTT spread (cross-region 2v2). | Med | Adaptive delay: default 3 ticks, grows to `ceil((p95 RTT/2 + jitter)/50ms)`, max 8; changes announced via server-stamped turn. | [ADR-0010](../adr/0010-netcode-transport-relay.md) |
| R14 | Background tab throttling: "run clock in the worker" is necessary but insufficient (timers in hidden tabs can still clamp; audio context suspends). | High | Worker-driven tick loop with catch-up; `visibilitychange` sends "away" heartbeat; relay keeps feeding turns; on refocus fast-forward. AI takeover still applies at 10 s silence. | [ADR-0006](../adr/0006-sim-worker-and-render-bridge.md), [ADR-0010](../adr/0010-netcode-transport-relay.md) |
| R15 | Map hacks accepted for casual; ranked "server replay checks" unspecified. Relay is Go, sim is TS. | Med | Ranked: post-match (and sampled live) re-sim in a headless Node worker running the *same* TS sim build; flag impossible-scouting heuristics (commands targeting never-visible entities). No Go re-sim. | [ADR-0017](../adr/0017-anti-cheat-ranked-integrity.md) |
| R16 | Desync "saves a report" — content of report, upload path and privacy undefined. | Med | Report = seed, versions, command log, last 2 snapshots, per-system sub-hashes; uploaded opt-in on casual, always on ranked (no PII). | [ADR-0014](../adr/0014-replays-snapshots-reconnect.md), [ADR-0018](../adr/0018-telemetry-privacy-balance.md) |
| R17 | Version compatibility undefined: replays break on every balance patch. | High | SIM_VERSION / PROTOCOL_VERSION / CONTENT_VERSION stored in replays; old sim builds lazy-loadable for playback; matchmaking pins exact triplet. | [ADR-0013](../adr/0013-versioning-and-release.md) |
| R18 | Snapshot every 30 s with no size budget; 400 entities + heightfield + flow-field caches. | Med | Snapshots exclude derivable caches (flow fields, meshes); target < 200 KB compressed; rebuild caches on load. | [ADR-0014](../adr/0014-replays-snapshots-reconnect.md) |
| R19 | Chat/moderation, reporting, and name filtering absent; required by portals and for ranked. | Med | v0.3: quick-chat pings only. v0.5: text chat opt-in, profanity filter, mute/report, block. | [ROADMAP v0.5](../plan/ROADMAP.md) |

### 2.3 Design and balance

| # | Issue | Sev | Resolution | Addressed by |
|---|---|---|---|---|
| R20 | Name collision: "Power" (resource) vs "Power-energy" (power cost) vs "leader points". | Med | Resources: **Supply**, **Power**. Power-ability cost: **Command Energy (CE)**. Unlock currency: **Leader Points (LP)**. Applied across content schema and UI strings. | [ADR-0012](../adr/0012-data-driven-content-effects.md) |
| R21 | Double comeback stacking: +25% LP for fewer buildings *and* disasters leaning toward the winner. Can feel like punishment for winning. | Med | Ranked: combined comeback multiplier capped (e.g. LP bonus ≤ 25%, disaster target bias weight ≤ 0.15, no bias if lead < 15%). All values in content data; telemetry tracks lead-change rate. | [ADR-0018](../adr/0018-telemetry-privacy-balance.md), content `comeback.ts` |
| R22 | Base-kill vs control-point timing: "hold 3 of 5 for 60 s" can end a match mid-siege in ways that feel cheap; ties undefined. | Med | Control-point win only enabled after 8:00; capture progress visible to all; countdown paused while any point is contested; tie → sudden-death (both lose CP win, base kill only). | Content `modes.ts`, FL tickets v0.2 |
| R23 | Blitz mode (5 min, start at T2) unbalanced: T2 artillery + instant terraform at 0:00; leaders tuned for LP over 12 min. | Med | Blitz: start T2 with fixed LP grant (2 powers unlocked), no ultimates before 2:00, no disasters, smaller map, CP win only. Separate balance table. Ship v0.6, not launch-critical. | [ROADMAP v0.6](../plan/ROADMAP.md) |
| R24 | 2v2/3v3 allied terraform griefing: ally can wall in or moat a teammate; anti-wall-in only checks *enemy* reachability. | High | Connectivity check covers every hub → every *other* hub (allies included); "no-terraform within 15 m" also applies to allied hubs unless the hub owner opts in; ally edits on your pads require your ping-approve. | [ADR-0008](../adr/0008-heightfield-terrain-and-terraform-transactions.md) |
| R25 | "Can't fully wall in": but leader powers (Tectonic Shift plateau, Deluge, Wildwood vehicle ban) may effectively wall in temporarily. | Med | Connectivity defines passability per movement class (infantry/vehicle/hover/air); every hub must reach enemy hubs for infantry *and* vehicle. Timed effects allowed to block ≤ 20 s. | [ADR-0009](../adr/0009-hierarchical-pathfinding-flow-fields.md) |
| R26 | Terra passive "Dozers 50% faster" + Tectonic Shift + Raise Ridge = turtle archetype; risk table notes turtling but CP win is only counter. | Med | Rising cost per level (1x/1.5x/2x), Rook/artillery crater soft ground, ridge HP-like "integrity". Telemetry: match length > 20 min rate per leader. | [ADR-0018](../adr/0018-telemetry-privacy-balance.md) |
| R27 | Vex "Undermine drops enemy base one level" contradicts "no terraform within 15 m of enemy hub" and "no disaster within 20 m of main base". | Med | Explicit exemption flag `ignoresHubProtection` on ultimates only, still subject to connectivity check; documented in content schema. | [ADR-0012](../adr/0012-data-driven-content-effects.md) |
| R28 | Supply numbers: 8 Supply/s start, extractor +4/s, nodes dry at ~6 min — no Power growth curve or upkeep, so late game floats resources. | Low | Model economy in a spreadsheet sim (content tooling) before v0.2; target spend-rate ≥ 90%. | FL-028 (balance harness) |
| R29 | Leader Shrine +50% LP and Kade 2x veterancy lack numbers for rank thresholds. | Low | Fill in content data; validator rejects missing fields. | [ADR-0012](../adr/0012-data-driven-content-effects.md) |
| R30 | Super unit "one at a time" — per player or per team in 3v3? | Low | Per player; 3v3 cap per team = 2. | Content `modes.ts` |

### 2.4 AI

| # | Issue | Sev | Resolution | Addressed by |
|---|---|---|---|---|
| R31 | "Basic skirmish AI" in v0.2 but AI must understand terraforming, height advantage, disasters, leader powers — otherwise co-op vs AI and tutorial are hollow. | High | Utility-AI over influence maps (threat, height advantage, chokepoints) with terraform "plays" as scripted templates (ramp-to-high-ground, ridge-block-lane, crater-the-ramp). AI runs as a deterministic "player" issuing commands (works for takeover and replays). | WORKSTREAMS: AI Opponent; ROADMAP v0.2/v0.4 |
| R32 | No difficulty ladder. | Med | Easy / Normal / Hard / Brutal: vary APM cap, reaction delay, scouting cheat (none at any level), economy efficiency. No resource cheats below Brutal. | ROADMAP v0.4 |
| R33 | AI takeover for disconnected human must act *for the team* without sabotaging (e.g. selling buildings). | Med | Takeover profile = "hold & defend" + spend economy; no destructive terraform near allies. | [ADR-0010](../adr/0010-netcode-transport-relay.md) |

### 2.5 Experience, platform, content

| # | Issue | Sev | Resolution | Addressed by |
|---|---|---|---|---|
| R34 | Onboarding for non-RTS players absent. Pads help, but camera, box select, control groups, terraform, powers are unfamiliar. | High | Tutorial-as-first-match (vs scripted AI on a small map), 5-min skill ramp, contextual hints, practice range. | [EXPERIENCE §2](../plan/EXPERIENCE.md) |
| R35 | Camera & controls unspecified (edge pan, rotation, zoom limits, height readability). | High | Fixed-pitch camera, optional 45° rotate snaps, zoom 3 levels with tilt; WASD + edge pan + MMB drag; full rebind; grid hotkeys option. | [EXPERIENCE §3](../plan/EXPERIENCE.md) |
| R36 | Height readability: 8 levels on a stylized map — players must read who has high ground instantly. | Med | Contour lines toggle, strata colors per level, unit "high ground" pip, terraform preview ghost with cost + red/green validity. | [EXPERIENCE §4](../plan/EXPERIENCE.md), [ADR-0007](../adr/0007-rendering-threejs-webgpu.md) |
| R37 | "Safari and WebGPU gaps" understated: Safari has stricter memory limits (iOS ~1.5 GB tab kills), audio unlock on gesture, no `requestIdleCallback` historically, OffscreenCanvas/WebGPU maturity varies, pointer-lock quirks. | High | Safari in weekly matrix and determinism CI (webkit); memory budget ≤ 1 GB; audio unlock on first click; WebGL2 path is the Safari default until WebGPU parity verified. | [ADR-0007](../adr/0007-rendering-threejs-webgpu.md), [ADR-0015](../adr/0015-performance-budgets-quality-tiers.md) |
| R38 | Mobile/tablet not addressed; portals get > 50% mobile traffic. | Med | Launch: desktop-first; tablet (iPad/Android ≥ 10") as v0.6 stretch with touch scheme (tap-select, drag-box, radial power menu). Phones: blocked with "play on desktop/tablet" + vs-AI only experiment post-1.0. | [EXPERIENCE §3](../plan/EXPERIENCE.md), ROADMAP v0.6 |
| R39 | "First match in < 15 s" and "first match after ~15 MB" not tied to network assumptions. | Med | Tighter budgets: shell < 200 KB gz, TTI < 3 s, first match < 10 MB, total < 40 MB; measured on 20 Mbps / 2020 laptop. | [ADR-0015](../adr/0015-performance-budgets-quality-tiers.md), [ADR-0016](../adr/0016-asset-pipeline-progressive-loading.md) |
| R40 | Shader-compile hitches (WebGPU pipeline creation, WebGL program link) at first explosion / first ultimate. | High | Warm all pipelines during loading screen + tutorial intro; pipeline cache key list generated in CI. | [ADR-0007](../adr/0007-rendering-threejs-webgpu.md), [EXPERIENCE §7](../plan/EXPERIENCE.md) |
| R41 | Audio absent: no system, budget, or mix priorities (yet "deep satisfying sound" is a feel pillar). | Med | WebAudio graph with voice limit (32), priority buckets (UI > VO > powers > combat > ambience), ~3 MB first-match audio, Opus/AAC dual encode. | WORKSTREAMS: Audio; [ADR-0016](../adr/0016-asset-pipeline-progressive-loading.md) |
| R42 | Localization absent. | Low | ICU message strings from v0.2, no hardcoded UI text; launch EN + 5 (ES, PT-BR, DE, FR, RU) for portals. | ROADMAP v0.6 |
| R43 | Telemetry schema and privacy absent ("log everything from day one"). | Med | Versioned event schema, no PII, consent banner (EU), guest IDs rotating, retention 13 months. | [ADR-0018](../adr/0018-telemetry-privacy-balance.md) |
| R44 | Accessibility absent. | Med | Colorblind team palettes, UI scale, reduced motion/shake, subtitles, hold-vs-toggle, remap. | [EXPERIENCE §5](../plan/EXPERIENCE.md) |
| R45 | Accounts: no guest flow, no account merge, no save/progression privacy. | Med | Guest-first (device ID), optional OAuth upgrade merges history; settings in localStorage + cloud on account. | [ADR-0011](../adr/0011-go-backend-services.md) |
| R46 | Map editor mentioned nowhere though "4 maps + per-map disaster pools" demand tooling. | Med | Internal heightmap+pad editor in v0.2 (dev-only); public editor post-1.0. | WORKSTREAMS: Tooling |
| R47 | Spectating/casting absent despite "exciting to watch" ultimates. | Low | Replay viewer = spectator (same code path); live spectate with 2-min delay for ranked in v0.6. | [ADR-0014](../adr/0014-replays-snapshots-reconnect.md) |
| R48 | Roadmap timeline (4–6 + 8 + 8 + 10–12 weeks) has no launch phase, no perf/polish buffer, no portal certification. | Med | Add v0.6 polish/perf/accessibility/PWA and v1.0 launch hardening. | [ROADMAP](../plan/ROADMAP.md) |
| R49 | Multiplayer alpha gate tests Chrome/Firefox/Safari only via playtest matches; no automated proof. | Med | Golden-replay cross-browser CI (Playwright chromium/firefox/webkit → identical hashes) on every PR from v0.1. | [ADR-0003](../adr/0003-deterministic-lockstep-simulation.md), FL-033 |
| R50 | "Dozer can't work while taking damage" — needs a definition (damage in last N ticks) to be deterministic and readable. | Low | `lastDamagedTick + 40` (2 s) blocks; UI shows interrupted icon. | Content data |

## 3. Severity summary

| Severity | Count | Must be resolved by |
|---|---|---|
| High | 16 | Before the milestone gate where they first apply (mostly v0.1–v0.3) |
| Med | 28 | Before v0.5 (ranked) |
| Low | 6 | Before v1.0 or explicitly deferred |
