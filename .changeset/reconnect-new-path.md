---
"@faultline/client": patch
"@faultline/protocol": patch
---

A reconnect alternates between `/ws` and a path the page has not used, `/ws/<n>`, and takes a new one when the browser
comes back online (ADR-0039). Firefox no longer holds the socket back for long after a long outage. The relay serves both
paths; deploy it before the client. `PROTOCOL_VERSION` stays 4: a relay that serves only `/ws` costs a retry, never the
connection.
