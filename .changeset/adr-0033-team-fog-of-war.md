---
"@faultline/sim": minor
"@faultline/arena": minor
"@faultline/devkit": minor
"@faultline/client": patch
---

Deterministic team fog of war (ADR-0033), off by default (`SimConfig.fog`). Visibility bitsets are part of the hashed
and snapshotted state and gate auto-targeting, `Attack`, `pointWithVision` powers, unitless terraforming, the takeover
AI and bots (`pnpm fl sim … --fog`, `pnpm fl bench sim --scene fog`). `SIM_VERSION` is now 7 and the `FLS1` state
snapshot format is now 2.
