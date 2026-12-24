---
"@faultline/client": minor
"@faultline/sim": minor
---

Online clients no longer load another client's state (ADR-0034). Every resume, resync and spectate rebuilds tick 0 from
the match descriptor and runs the relay's turn log, which closes a way to plant altered state in another player's game.
The relay asks for and keeps no snapshots. The wire format is unchanged.

Breaking for the sim worker protocol: `restoreState` no longer takes `expected`, and `restoreRejected`,
`captureCheckpoint` and `checkpointSnapshot` are gone. `SimClient.restore` is replaced by `rebuild(catchUpTick)`.
