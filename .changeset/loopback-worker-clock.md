---
"@faultline/sim": minor
"@faultline/client": minor
"@faultline/devkit": patch
---

FL-023 / FL-035: the sim worker is turn-driven in every mode. Single-player runs through an in-worker
`LoopbackRelay` that mirrors the Go relay's ordering (`max(targetTick, nextTurn)`, arrival order, player
stamping) with a configurable input delay (default 3 ticks); `Sim.enqueue` is no longer used by the host.
The worker clock catches up after a hidden-tab stall at up to 8 ticks per wake (identical hashes), keeps
running while the tab is hidden, and emits an "away" heartbeat. The version guard treats `loopback.ts` as
host code. No state-hash change.
