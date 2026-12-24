---
"@faultline/sim": patch
---

Fix restored `FLS1` snapshots diverging from the original simulation when pathing was behind the terrain: an edit made
on the snapshot tick after the pathing update (a Dozer finishing), a portal graph first built after such an edit, or a
route computed before the terrain around its goal changed. Replay seeking and online resumes were affected.

`STATE_SNAPSHOT_FORMAT_VERSION` is now 3 and version 2 snapshots are rejected. The new fields are empty unless one of
those cases applies. `SIM_VERSION` does not change.
