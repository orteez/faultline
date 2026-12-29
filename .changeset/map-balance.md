---
"@faultline/sim": minor
"@faultline/map": minor
"@faultline/arena": minor
"@faultline/content": minor
---

Fix the starting-side bias on authored maps and lift Mara. `SIM_VERSION` is now 12.

- Each player starts on their team's side of the map, so a 1v1 on Snow Ridge or Overgrown City uses two mirrored hubs
  instead of two on the same half. `SimMap.starts` carries the hub's `team`, and `loadMapIntoWorld` takes the teams.
- A control point that is its own mirror image sits on the true centre line, and each side's bot approaches it from
  its own side.
- `@faultline/arena` loads maps with `toSimMap` from `@faultline/map`; `simMapFromFaultlineMap` is gone.
- Mara: Flood now deals 60 damage to enemy units and floods ground below height 5 (was 3). Riptide stuns without
  throwing units back. Bots no longer cast Freeze, which only helped the enemy across water.
- Other leaders: Vex's Hive Spawn costs 65 (was 75), Rook's Drop Bunker 90 (was 70), Kade's Overwatch 65 (was 50).
