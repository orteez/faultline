---
"@faultline/client": patch
"@faultline/sim": patch
---

Online play follows the v3 netcode contract (ADR-0026, 0028, 0029, 0030, 0031): every match is built from a
`MatchDescriptor`, tickets and resume tokens stay in `sessionStorage`, F5 resumes, snapshots are captured at the
requested tick and verified on restore, results and desync reports are sent automatically, and the queue survives
hidden tabs, restarts and busy servers. The worker posts a tick-0 hash in lockstep mode.

The client now speaks the new API: private lobbies with leader and slot picking, ready and host launch, connecting from
a grant (lobby, quick play and spectate), and replay sharing with a guest token within the 2 MiB limit.
