# ADR-0025: Relay load and network-soak testing with simulated headless clients

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** WS-NET, WS-OPS
- **Related:** [ADR-0010](0010-netcode-transport-relay.md), [ADR-0011](0011-go-backend-services.md),
  [ADR-0014](0014-replays-snapshots-reconnect.md), [ADR-0019](0019-headless-arena-simulation.md)

## Context

ADR-0010 makes two claims the relay has never been measured against:

- capacity: "one relay core handles hundreds of matches", with a 50 ms turn clock that must not slip;
- resilience: a netem soak of 6 clients at 80 ms ± 20 ms and 1% loss for 15 minutes must give 0 desyncs, an input
  delay `D` ≤ 4 and no turn gap > 300 ms at the clients (ADR-0010 has since replaced the gap limit with a budget).

`server/internal/relay/room_test.go` tests room logic in-process. Nothing drives the relay over real WebSockets with
many concurrent matches, and nothing injects latency, jitter or loss. Both matter before the v0.3 multiplayer alpha,
when real players start depending on the relay.

## Decision

**We will build a Go load generator, `server/cmd/loadgen`, that runs many simulated lockstep clients against a relay
over real WebSockets, and use it for a capacity benchmark and a network-impairment soak.**

1. **Simulated client.** Speaks the real handshake and binary protocol from `server/internal/protocol`, sends commands
   at a realistic rate (sampled from arena matches, ADR-0019: ~20 B per command, a few commands per second per player),
   answers `PING`, and records per-turn arrival time. It reports the state hash the relay expects by replaying a
   recorded arena match's per-tick hashes, so the relay's desync detection is exercised without running the sim in Go.
2. **Capacity benchmark.** `go run ./cmd/loadgen --matches N --players 2..6 --duration 5m` ramps match count until a
   threshold trips. It reports, per step: turn-broadcast latency p50/p99 (relay receive → client receive), turn-clock
   slip, CPU and memory of the relay process, and goroutine count. The result is "matches per core at p99 turn latency
   < 20 ms".
3. **Impairment soak.** On Linux CI, run relay and loadgen in network namespaces with `tc netem` applying the ADR-0010
   profile (80 ms ± 20 ms, 1% loss), plus a harsher nightly profile (150 ms ± 50 ms, 3% loss, a 2 s outage per
   client). Assert the ADR-0010 acceptance numbers. Where namespaces are unavailable, loadgen applies the same delay
   and drop in-process as a fallback.
4. **Schedule.** Capacity benchmark nightly with trend output; impairment soak nightly and before every release tag.
   Neither blocks PRs.

## Alternatives considered

1. **k6 or Artillery with WebSocket scripts.** *Rejected because* they would need a reimplementation of our binary
   protocol in their scripting language; Go reuses the real codec.
2. **Run real browser clients (Playwright) for load.** *Rejected because* a few dozen browsers cost more than thousands
   of Go goroutines and add nothing the relay can observe.
3. **Measure in production with telemetry only (ADR-0018).** *Rejected as the only source:* it arrives after players
   are affected. Kept to calibrate the loadgen traffic model.

## Consequences

**Positive**

- ADR-0010's capacity and resilience claims become measured numbers with a trend line, before players depend on them.
- Relay regressions (lock contention, allocation per turn, slow fan-out) show up as latency or slip on the nightly
  chart.

**Negative / costs**

- `tc netem` needs privileges available on GitHub-hosted Linux runners but not on all developer machines; the
  in-process fallback is less faithful.
- The client traffic model is an approximation until real telemetry exists.

## Verification

- The soak with the ADR-0010 profile passes: 0 desyncs, `D` ≤ 4, and over 15 minutes at most 25 client turn
  gaps > 300 ms and none > 1000 ms (the budget and its reasoning are in ADR-0010).
- Capacity: ≥ 200 concurrent 1v1 matches on one core at p99 turn latency < 20 ms (the "hundreds of matches" claim);
  the nightly fails on a > 20% drop against the last 7-day median.
- Loadgen detects an injected relay bug (an artificial 100 ms stall in turn broadcast) as a slip alarm.

## Revisit when

- WebTransport or WebRTC transports are added (ADR-0010): loadgen gains those transports.
- Production telemetry shows traffic shapes the model does not cover (spectators > 50, team games at scale).
