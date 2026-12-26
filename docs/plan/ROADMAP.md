# Faultline Roadmap

SemVer for the game, `0.x` until launch ([ADR-0013](../adr/0013-versioning-and-release.md)). Each milestone ends with a release tag `vX.Y.Z` cut only when its **exit gate** passes. Gates are measurable and automated wherever possible.
Related: [review](../design/review.md) · [WORKSTREAMS](./WORKSTREAMS.md) · [BACKLOG v0.1](./BACKLOG-v0.1.md) · [EXPERIENCE](./EXPERIENCE.md)

Assumed team: 6–8 engineers + 2 artists + 1 designer + 1 audio (part-time), or equivalent agent swarm with human review. Weeks are calendar weeks.

## Timeline

| Version | Name | Weeks | Start → End (wk) | Headline |
|---|---|---|---|---|
| v0.1.0 | Prototype | 5 | 1 → 5 | Is terraforming fun and fast in a browser? |
| v0.2.0 | Vertical Slice | 8 | 6 → 13 | A 12-min match vs AI people want to replay |
| v0.3.0 | Multiplayer Alpha | 8 | 14 → 21 | 1v1 online, zero desyncs, Verdant faction (Mara) |
| v0.4.0 | Beta 1 — Factions | 6 | 22 → 27 | All 6 leaders, 2v2, AI ladder, 3 maps |
| v0.5.0 | Beta 2 — Competitive | 6 | 28 → 33 | Accounts, ranked MM, 3v3, full disasters, 4 maps |
| v0.6.0 | Beta 3 — Polish | 5 | 34 → 38 | Perf tiers, accessibility, PWA, portals, localization |
| v1.0.0 | Launch | 4 | 39 → 42 | Hardening, live-ops, launch on web + portals |

Total ≈ 42 weeks (GDD implied ~32 with no polish or launch phase; see review R48). Patch releases (`v0.x.y`) ship weekly to the internal playtest channel from v0.2.

```mermaid
gantt
  dateFormat  X
  axisFormat  wk %s
  section Milestones
  v0.1 Prototype        :a1, 1, 5w
  v0.2 Vertical Slice   :a2, after a1, 8w
  v0.3 MP Alpha         :a3, after a2, 8w
  v0.4 Beta Factions    :a4, after a3, 6w
  v0.5 Beta Competitive :a5, after a4, 6w
  v0.6 Beta Polish      :a6, after a5, 5w
  v1.0 Launch           :a7, after a6, 4w
  section Long-lead (parallel)
  Netcode relay + lockstep spike :n1, 4, 10w
  Style target art               :s1, 3, 8w
  Cross-browser determinism CI   :d1, 2, 4w
```

## Critical path

`fixed math + PRNG` → `sim tick + heightfield + terraform txn` → `hierarchical pathfinding + flow-field invalidation` → **v0.1 gate (fun + perf)** → `base pads/economy/combat + skirmish AI` → **v0.2 gate (replayable match)** → `lockstep over relay + desync hashing + snapshot/reconnect` → **v0.3 gate (100 clean cross-browser matches)** → `ranked integrity (headless re-sim) + accounts + MM` → **v0.5 gate** → `perf tiers + portal builds` → **v1.0**.

Off-critical-path but long-lead (start early, in parallel): style target art (wk 3), relay skeleton + protocol (wk 4, scaffold exists), cross-browser golden-replay CI (wk 2), audio direction (wk 8), AI terraform reasoning (wk 8).

---

## v0.1.0 — Prototype (5 weeks)

**Goal:** answer the riskiest question — is terraforming fun and fast in a browser — with gray-box art and single player.

| In scope | Out of scope |
|---|---|
| Heightfield (2 m cells, 8 levels, 16×16 chunks), chunk remesh | Factions, art, VFX beyond debug |
| Dozer raise/lower/ramp via transactional terraform | Netcode (beyond protocol codec) |
| Incremental connectivity (anti-wall-in) | Economy, buildings, leaders (data only) |
| HPA* chunk portal graph + cached flow fields, invalidation, time-sliced rebuild | AI opponent |
| One combat unit type, move/attack, height bonus | Accounts, backend services |
| Sim worker + render bridge (SAB + postMessage), interpolation | Audio (placeholder clicks only) |
| RTS camera, box select, control groups (basic), terraform preview ghost | |
| Golden-replay test harness + cross-browser determinism CI | |
| Perf HUD + benchmark scene | |

**Exit gate (all must pass):**

| Metric | Target | How measured |
|---|---|---|
| Unit throughput | 300 units moving, 60 fps p95 ≤ 16.7 ms frame on 2020 integrated GPU (Intel Iris Xe class) | `bench:units300` scene, Playwright + perf HUD export |
| Sim tick | ≤ 8 ms p95 in worker with 300 units | worker tick timer |
| Edit latency | terraform edit + local path invalidate + first usable field ≤ 2 ticks | sim micro-bench `terraform_path_2tick` |
| Determinism | identical state hashes chromium/firefox/webkit on 5 golden replays | CI job `determinism` |
| Fun | ≥ 4/5 playtesters (n ≥ 8) rate "changing terrain feels good" ≥ 4/5; ≥ 50% use Dozer > 10× in 10 min sandbox | playtest form + telemetry |

**Risk burn-down:** terraform fun (High → Low), browser perf of heightfield + pathing (High → Med), cross-browser determinism (High → Med), worker transport on non-isolated pages (Med → Low).

---

## v0.2.0 — Vertical Slice (8 weeks)

**Goal:** one complete, replayable 12-minute match vs AI with final-quality look for a thin slice.

| In scope | Out of scope |
|---|---|
| Vanguard faction full roster (T1–T3), Terra + Rook leaders | Verdant faction |
| Base hubs, 5 sockets + 4 turret slots, Supply/Power economy, tiers | Online multiplayer |
| LP + Command Energy, powers, ultimates w/ telegraph | Ranked, accounts |
| Control points + base-kill win, CP win after 8:00 (review R22) | 2v2/3v3 |
| 1 map (sunlit canyon) + 2 disasters (flash flood, earthquake) | Full disaster set |
| Skirmish AI "Normal" incl. 3 terraform plays | AI difficulty ladder |
| Style target signed off; toon shader, strata cliffs, terraform juice | Quality tiers beyond low/high |
| Tutorial-as-first-match v1, HUD, minimap, rebind | Localization (strings externalized only) |
| Audio v1: terraform, combat, UI, music stub | VO |
| Snapshots every 30 s + local replay save/play | Replay sharing |
| Telemetry v1 (local + opt-in upload) | Balance dashboards |

**Exit gate:**

| Metric | Target |
|---|---|
| Replay intent | ≥ 70% of playtesters (n ≥ 15, incl. ≥ 5 non-RTS players) choose "play again" |
| Match length | median 11–15 min vs Normal AI |
| Time to first fight | median ≤ 90 s |
| Tutorial completion | ≥ 80% of non-RTS testers finish without help |
| Perf | 60 fps p95 on 2020 iGPU in full match; first match playable ≤ 10 MB download |
| Stability | 0 crashes in 50 AI matches (soak) |

**Risk burn-down:** art scope (High → Med via style target), AI understanding terrain (High → Med), match pacing/turtling (High → Med), onboarding (High → Med).

---

## v0.3.0 — Multiplayer Alpha (8 weeks)

**Goal:** 1v1 online that never desyncs, survives bad networks, and has the second faction.

| In scope | Out of scope |
|---|---|
| Lockstep over WebSocket relay (server-stamped turns), adaptive input delay | WebRTC/WebTransport |
| Desync hashing every 50 ticks + report capture/upload | Ranked validation |
| Stall policy + AI takeover at 10 s (as in-TURN `PLAYER_CONTROL`, PROTOCOL_VERSION 2, so replays capture it — ADR-0010 §6) + reconnect via snapshot + fast-forward | Accounts (guest only) |
| Verdant faction + Mara (Sylva/Vex in v0.4) | Matchmaking (lobby codes + quick-play queue only) |
| Replays: seed + command log, version triplet, shareable link (unlisted) | |
| Go relay deployed (1 region), lobby service, private match links | |
| Quick-chat pings | Text chat |
| Second map (twilight crystal marsh) | |

**Exit gate:**

| Metric | Target |
|---|---|
| Desyncs | 0 in 100 test matches across Chrome, Firefox, Safari (incl. ≥ 30 mixed-browser) + 10k automated bot matches in CI nightly |
| Netcode | playable at 150 ms RTT ±30 ms jitter, 2% loss; stall < 1% of match time at 100 ms RTT |
| Reconnect | ≥ 95% succeed; rejoin in ≤ 10 s for a 12-min match |
| Relay | 500 concurrent matches on one 2-vCPU instance; p99 turn fan-out ≤ 5 ms |
| Replays | 15-min replay ≤ 500 KB; plays back bit-identically |

**Risk burn-down:** desyncs (Med → Low), network feel (High → Med), background tab stalls (High → Low).

---

## v0.4.0 — Beta 1: Factions & Team Play (6 weeks)

**Goal:** full launch roster and 2v2.

| In scope | Out of scope |
|---|---|
| Kade, Sylva, Vex leaders (all 6 complete) | 3v3 |
| 2v2 with allied terraform protections (review R24) | Ranked |
| AI difficulty ladder Easy/Normal/Hard/Brutal; co-op vs AI | |
| Third map (snowy ridge line) + volcano, sandstorm/blizzard | |
| Closed beta (invite links, ~500 players) | |
| Balance telemetry dashboards v1 | |

**Exit gate:** every leader 45–55% win rate across ≥ 200 matches each (AI + human); no leader pick rate < 8%; 2v2 desync rate 0 in 100 matches; allied-grief reports < 1 per 100 matches; Hard AI beats median closed-beta player ≥ 50%.

**Risk burn-down:** leader balance (High → Med), team griefing (Med → Low), AI coverage of all powers (Med → Low).

---

## v0.5.0 — Beta 2: Competitive (6 weeks)

**Goal:** ranked-ready platform.

| In scope | Out of scope |
|---|---|
| Accounts (guest → OAuth upgrade, merge history) | Seasons/battle pass |
| Matchmaking (Glicko-2), ranked 1v1, unranked 2v2/3v3 queues | Ranked team queues (post-1.0) |
| 3v3 (pop cap 50/player) | |
| Full disaster set incl. meteor shower, Off/Light/Chaos settings, ranked = Light | |
| Ranked integrity: headless Node re-sim of ranked matches, impossible-scouting flags | |
| Text chat (opt-in), mute/report/block, name filter | |
| Fourth map (overgrown ruined city); 2 regions for relay | |
| Open beta | |

**Exit gate:** 3v3 at 60 fps p95 on 2020 iGPU (400 sim entities / 200 visible); MM queue time p50 < 60 s at ≥ 300 CCU; 100% ranked matches re-simulated within 10 min with hash match; reconnect ≥ 97%; crash rate < 0.5% of sessions.

**Risk burn-down:** map-hack cheating in ranked (Med → Low), 3v3 perf (High → Med), community toxicity (Med → Low).

---

## v0.6.0 — Beta 3: Polish, Performance, Reach (5 weeks)

**Goal:** make it the best-feeling browser RTS on every machine and portal.

| In scope | Out of scope |
|---|---|
| Quality auto-tier low/med/high with runtime adaptation ([ADR-0040](../adr/0040-graphics-quality-tiers-one-ladder.md)) | Phones; an ultra tier (waits for bloom or similar) |
| Shader/pipeline warmup, zero hitches > 50 ms in matches | |
| Accessibility checklist complete ([EXPERIENCE §5](./EXPERIENCE.md)) | |
| PWA: offline vs AI, install prompt | |
| Portal builds (itch, CrazyGames, Poki SDK adapters) | |
| Localization EN + ES, PT-BR, DE, FR, RU | |
| Tablet touch controls (stretch), controller (stretch) | |
| Blitz mode (review R23), live spectate (2-min delay) | |
| Replay clips (WebCodecs export) | |

**Exit gate:** all [EXPERIENCE KPI](./EXPERIENCE.md#10-kpis) targets met in open beta for 2 consecutive weeks; Lighthouse PWA pass; portal QA checklists pass; WCAG-inspired a11y audit pass.

**Risk burn-down:** Safari/WebGPU gaps (Med → Low), low-end perf (Med → Low), reach/distribution (Med → Low).

---

## v1.0.0 — Launch (4 weeks)

**Goal:** stable public launch with live-ops.

| In scope | Out of scope |
|---|---|
| Load test (5× expected CCU), chaos test relay failover | New content |
| Live-ops: feature flags, content hot-patch (CONTENT_VERSION), rollback runbook | |
| Old-sim lazy loading for replays verified across all 0.5+ builds | |
| Launch marketing builds, press kit, trailer capture from replays | |

**Exit gate:** 7-day release candidate soak: crash < 0.3% sessions, desync < 1 in 2,000 matches, p95 frame ≤ 16.7 ms on median hardware, D1 retention ≥ 35% in soft-launch cohort.

## Risk register burn-down

| Risk | v0.1 | v0.2 | v0.3 | v0.4 | v0.5 | v0.6 | v1.0 |
|---|---|---|---|---|---|---|---|
| Terraform not fun/fast | **High→Low** | Low | Low | Low | Low | Low | Low |
| Desync across browsers | High→Med | Med | **→Low** | Low | Low | Low | Low |
| Turtling / long matches | High | **→Med** | Med | Med | →Low | Low | Low |
| Art scope creep | High | **→Med** | Med | Med | Low | Low | Low |
| AI can't use terrain | — | **High→Med** | Med | →Low | Low | Low | Low |
| Leader balance | — | Med | Med | **High→Med** | Med | →Low | Low |
| Ranked cheating | — | — | Med | Med | **→Low** | Low | Low |
| Safari / WebGPU gaps | High | Med | Med | Med | Med | **→Low** | Low |
| Low-end perf | High | Med | Med | Med | High (3v3)→Med | **→Low** | Low |
