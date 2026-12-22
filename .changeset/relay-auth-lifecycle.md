---
"@faultline/protocol": patch
---

Relay: Ed25519 slot-bound tickets and resume tokens, tick-0 setup gate, verified snapshots, desync resync, match
results and lifecycle, spooled result and replay delivery, and drain on SIGTERM (ADR-0026, 0028, 0029, 0030). The relay
now requires `RELAY_TICKET_PUBLIC_KEYS` unless `FAULTLINE_DEV_INSECURE=1`; `RELAY_TOKEN_SECRET` is gone.
