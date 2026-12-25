---
"@faultline/client": patch
"@faultline/protocol": patch
---

A reconnect can use a path the page has not used, `/ws/<n>`: in turn with `/ws` after a failed attempt, and at once when
the browser comes back online (ADR-0039). Firefox no longer holds the socket back for long after a long outage. The relay
serves both paths; deploy it before the client. `PROTOCOL_VERSION` stays 4: a relay that serves only `/ws` costs waiting,
never the connection.
