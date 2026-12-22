---
"@faultline/client": minor
"@faultline/protocol": minor
"@faultline/sim": minor
---

Online bot slots (ADR-0032): a coop lobby host can add bots, the relay names one connected player as their host
(`botHost` / `botHostEnd`, PROTOCOL_VERSION 3, unreleased), and that client runs them from
`@faultline/arena/bots` in its sim worker. No SIM_VERSION change.
