---
"@faultline/client": patch
---

After a return on a new path, the next reconnects use new paths too, and `/ws` comes back into turn only after 30 s
(ADR-0039). Firefox no longer holds back a reconnect for seconds after a drop that follows a longer outage.
`PROTOCOL_VERSION` stays 4.
