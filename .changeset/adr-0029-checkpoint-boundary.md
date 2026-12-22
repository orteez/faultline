---
"@faultline/protocol": patch
---

Define checkpoint `T` in WIRE.md and accept hashes and snapshots at `tick == nextTurn` in the relay, so desyncs are
detected for low-latency clients (ADR-0029).
