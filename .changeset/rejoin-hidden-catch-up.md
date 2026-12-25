---
"@faultline/client": patch
"@faultline/sim": patch
---

Online rejoin, reload, resync and spectator join are faster, and show a progress screen instead of the replayed
history. The client loads the map and starts the sim worker before it says `hello`, so the rebuild starts with the
first turn, and it posts the history to the worker in batches. The worker says when catch-up mode is over
(`historyEnd`) and takes several turns in one `turns` message. State hashes and the wire format are unchanged.

The match's map id is now kept in this tab's stored match (`sessionStorage`), so a reload loads the map before the turns arrive.
