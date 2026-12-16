# ADR-0003: Deterministic lockstep simulation at 20 Hz in a Web Worker

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0004](0004-fixed-point-math-and-prng.md), [ADR-0005](0005-ecs-data-layout.md), [ADR-0006](0006-sim-worker-and-render-bridge.md), [ADR-0010](0010-netcode-transport-relay.md), [ADR-0014](0014-replays-snapshots-reconnect.md), [ADR-0017](0017-anti-cheat-ranked-integrity.md)

## Context

Faultline matches have up to 6 players, 400 simulated entities (mode pop caps 1v1 80,
2v2 60, 3v3 50 per player, pop weighted per unit, plus projectiles and props), and a
terrain heightfield that every player and disaster can rewrite (hundreds of cells per
event). Players are on consumer connections inside browser tabs and portal iframes.
The GDD asks for: tiny bandwidth, replays of a few hundred KB, cross-browser play,
and resumable matches.

State that must stay in sync each tick: ~400 entities × ~60 B of hot state plus terrain
(256×256 cells × 3 B ≈ 196 KB). Sending that, even as deltas, is orders of magnitude
more than sending inputs.

## Decision

**Every client runs the same deterministic simulation; only commands travel the network.**

- **Tick rate:** 20 Hz fixed (`TICK_MS = 50`). Sim time is the integer tick counter;
  nothing in the sim reads wall-clock time. Durations in content data are in ticks.
- **Where:** a dedicated Web Worker (ADR-0006). The main thread never blocks on the sim;
  the sim never blocks on rendering.
- **Inputs:** a tick's only inputs are (a) the previous state, (b) the ordered command
  list for that tick delivered by the relay, (c) the match seed. Pure function:

  ```ts
  step(state: World, cmds: readonly Command[]): void   // mutates in place, no I/O
  ```
- **Ordering authority:** the relay stamps every command with a turn number and order
  (ADR-0010). Commands are scheduled for `tick = currentTurn + inputDelay` where input
  delay defaults to 3 ticks (150 ms) and grows with RTT. Within a tick, commands are
  applied in relay order (then `slot`, then `seq` as tie-break) before any system runs.
- **Command, not state:** commands are intents (`Move{units, target}`, `Build{socket,
  type}`, `CastPower{id, target}`, `Terraform{area, delta}`) ~20 B each. Validation (cost,
  cooldown, range, anti-wall-in) happens *inside the sim*, so an invalid or cheated
  command is rejected identically on every client.
- **No progress without a turn:** the worker advances tick `T` only after turn `T` is
  received. If turns are late, the worker waits (render keeps interpolating, UI stays
  live). If it falls behind (hidden tab, slow device), it catches up at up to 8 ticks
  per 50 ms slice, bounded so the worker still posts render snapshots.
- **Stall policy:** the relay owns the clock and never waits for a slow client, so one
  lagging player cannot freeze the others. A client > 3 s behind shows "catching up";
  10 s of silence → relay injects `PLAYER_CONTROL{slot, AI}` as an ordinary command and
  the built-in deterministic AI drives that slot from that tick (details ADR-0010).
- **Desync detection:** every `HASH_INTERVAL = 50` ticks (2.5 s, content-configurable)
  the worker computes xxhash32 over all sim typed arrays, terrain, RNG states and tick;
  sends `{tick, hash}`. The relay compares across slots. On mismatch it requests a
  bounded state dump (≤ 2 MB) + command log from each client, stores a desync report,
  and ends the match as no-contest (resync-from-snapshot is a later upgrade, ADR-0014).
- **Single-player and AI matches** run the same code with a local in-process "relay"
  that stamps turns at 20 Hz, so there is exactly one sim path to test.
- **Ranked validation:** because the sim is a pure TS function, ranked replays are
  re-simulated headless in Node (a worker pool behind the Go API), not in Go
  (ADR-0017). Go never reimplements game rules.

Tick pipeline inside the worker:

```
recv TURN(T) → decode cmds → applyCommands → systems[0..N] (fixed order, ADR-0005)
            → if T % 50 == 0: hash → write render snapshot (ADR-0006) → emit events
```

## Alternatives considered

1. **Client-server authoritative with snapshots/deltas (Quake/Overwatch style).**
   *Rejected:* 400 entities + terrain churn costs ~20–60 KB/s per client even with
   delta compression and interest management, versus ~0.2–1 KB/s for commands; a server
   must run every match's sim (hosting cost × concurrency, and a Go port or a Node sim
   per match); terrain edits of hundreds of cells cause burst packets exactly at the
   dramatic moment. Its benefits (no map hack, late join) are handled acceptably by
   ranked replay validation and snapshot reconnect.
2. **Rollback netcode (GGPO-style).** *Rejected:* rollback must re-simulate up to ~8
   ticks per frame; at 400 entities + flow fields a tick costs up to 8 ms, so
   re-simulating is infeasible on a laptop. RTS players tolerate 150 ms command latency
   if acknowledgement feedback is instant (handled locally on the main thread).
3. **Peer-to-peer lockstep (each peer waits for all inputs).** *Rejected:* one bad link
   stalls everyone, lag switching is trivial, NAT traversal fails in portals. A relay as
   ordering authority fixes all three (ADR-0010).
4. **Higher tick rate (30/60 Hz).** *Rejected:* doubles or triples CPU for no gameplay
   gain at RTS unit speeds; 20 Hz + render interpolation looks smooth on 144 Hz
   displays (ADR-0006).
5. **Sim on the main thread.** *Rejected:* GC or a 10 ms pathing spike would drop
   frames and delay UI; background-tab `rAF` throttling would stall lockstep.

## Consequences

**Positive**
- Bandwidth ~2 MB per 15-minute match; replays are seed + command log (~100–300 KB).
- Server is a cheap packet sorter; thousands of matches per relay core.
- Free features: replays, spectating (delayed turns), deterministic AI takeover,
  reconnect by snapshot + fast-forward, ranked re-simulation.

**Negative / costs**
- Every line in `packages/sim` must be deterministic (ADR-0004/0005); one stray
  `Math.sin` is a desync. Mitigated by lint, purity script and CI replays.
- Full game state on every client → fog-of-war map hacks are possible; accepted for
  casual, detected for ranked (ADR-0017).
- Command latency = input delay (≥ 150 ms); UI must fake responsiveness (move markers,
  unit barks, selection) on the main thread.
- Late join is impossible without snapshot transfer; spectators join via snapshot.
- Sim changes that alter results bump `SIM_VERSION`; old replays need old sim builds
  (ADR-0013).

## Verification

- `packages/sim/test/golden/*.replay`: CI replays 20 recorded matches in Node and
  asserts the final and every-50-tick hashes equal the committed golden hashes.
- Playwright determinism job: the same replays in Chromium, Firefox, WebKit produce
  byte-identical hash streams (milestone gate v0.3: 0 desyncs in 100 matches).
- Soak: 1,000 random-command fuzz matches × 18,000 ticks in Node, run twice with the
  same seed → identical hashes.
- Perf: `pnpm bench:sim` with 400 entities + 2 concurrent large terraforms, p95 tick
  < 8 ms on the reference 2020 laptop (ADR-0015).
- Bandwidth telemetry: p95 upstream per player < 1 KB/s.

## Revisit when

- A design need (e.g. 8v8 or 2,000 units) pushes tick cost above budget.
- Map-hack cheating materially hurts ranked retention despite replay validation.
- WebTransport/WebRTC datagrams make a hybrid model cheaper (ADR-0010).
