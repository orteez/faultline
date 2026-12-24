---
"@faultline/sim": minor
"@faultline/client": patch
---

ADR-0034 §6: catch-up mode in the sim worker. An online client more than 100 turns behind simulates in slices of
about 50 ms, yields through a `MessageChannel` instead of a clamped timer, and publishes one frame per slice. It posts
no sim events, automatic snapshots or bot commands, and marks `matchState` with `catchingUp` so that the client plays
no old sounds. No SIM_VERSION or PROTOCOL_VERSION change.
