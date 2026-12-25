---
"@faultline/protocol": patch
---

Add the relay → client `playerQuiet` control message (ADR-0038), which says that a player has gone silent and how long
is left until the AI takes over. `PROTOCOL_VERSION` stays 4: older clients ignore it.
