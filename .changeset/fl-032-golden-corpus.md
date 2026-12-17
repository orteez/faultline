---
"@faultline/devkit": minor
---

Golden replay corpus (FL-032): add `combat`, `rejection` and `rebuild-storm` goldens. Their sources are checked in
(`golden/scripts/combat.json`, `golden/scripts/rejection.json`, and the `rebuild-storm` scenario), and
`fl golden create <name>` now also resolves `packages/devkit/golden/scripts/<name>.json`.
