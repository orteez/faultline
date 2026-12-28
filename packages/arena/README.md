# @faultline/arena

Headless Faultline matches for Node only. It runs the real `@faultline/sim` with the real (or patched) `@faultline/content`.
Deterministic bots issue protocol `Command`s through the same `Sim.enqueue` path players use. On top of single matches it
provides worker-thread batches, parameter sweeps and A/B comparison with significance tests. See
[ADR-0019](../../docs/adr/0019-headless-arena-simulation.md).

```sh
pnpm fl sim --help                       # via the devkit (forwards to cli(argv))
node packages/arena/bin/fl-sim.mjs ...   # or directly (bin: fl-sim)
```

## Simulating games fast

Measured on the 4-core dev container (Node 22):

| What                                                                          | Result                                   | Target                |
| ----------------------------------------------------------------------------- | ---------------------------------------- | --------------------- |
| One full 1v1 15-minute match (18 000 ticks, both armies at ~80 pop), one core | **~95–150 ms, 120 000–185 000 ticks/s**  | ≥ 3000 ticks/s, ≤ 6 s |
| `sim bench`: 200 mixed matches on 4 workers                                   | **3.3 s** (≈ 1.6 s projected on 8 cores) | ≤ 60 s on 8 cores     |
| 1200-match round robin (6 leaders × 5 bots) on 4 workers                      | 13 s                                     | —                     |

Iterate with `--seeds 10–20`, then confirm with 100+. Always pass `--json` when a program reads the output.

### Commands

```
sim match   [--seed N] [--leaders a,b] [--bots x,y] [--replay] [--hash-every N]
sim batch   [--seeds N | --games N] [--leaders a,b,...|all] [--bots x,y,...|all] [--mirrors] [--workers N]
sim sweep   --param path=lo..hi:step [--param ...] [--seeds N] [--leaders ...] [--bots ...]
sim compare <a.jsonl> <b.jsonl>
sim compare --base <git-ref> [batch flags]
sim bench   [--matches N] [--workers N]

common: --json  --out <file>  --override path=value (repeatable)  --max-ticks N  --fog
        --map procedural|<file.fmap|file.json>  --seed-start N  --bot-interval N
        --disasters off|light|chaos
```

- **Leaders** are `terra`, `rook` and `kade` (Vanguard) and `sylva`, `mara` and `vex` (Verdant).
- **Bots** are `rush`, `boom`, `turtle`, `terraformer`, `random` and `scripted`. Use `scripted:<file.json>` to run a
  JSON build order.
- **Lists**: a single entry plays a mirror. Several entries play every ordered pair, so both slots get covered;
  `--mirrors` adds the a-vs-a games.
- **Disasters** are `off` unless asked for, while the client's local matches default to `light`. A file map's biome
  limits which disasters strike, as in the client. No bot reads disaster warnings or moves out of the way. With
  `compare --base`, the ref must support the flag.
- **Overrides** use a dotted path into the content. Id-keyed tables accept the full id or a unique suffix:
  `units.vg_hammer_tank.hp=300`, `units.hammer_tank.hp=300`, `rules.startingSupply=600`,
  `rules.sim.controlWinAfterTick=9000` (sim tuning, see `SimTuning` in `@faultline/sim`). Values must stay integers
  where the content requires them, and a mistyped id is an error.
- **`--base <ref>`** checks the ref out into a temporary `git worktree` and runs the same batch there with its own arena.
  It reuses this checkout's `node_modules`. The ref must already contain `packages/arena`. If it does not, run
  `batch --out` on both sides and compare the two files.

### Recipes

**Balance change** (baseline → override → compare):

```sh
pnpm fl sim batch --leaders all --bots boom,rush,turtle --seeds 20 --out base.jsonl
pnpm fl sim batch --leaders all --bots boom,rush,turtle --seeds 20 --override units.hammer_tank.hp=300 --out buff.jsonl
pnpm fl sim compare base.jsonl buff.jsonl          # win-rate deltas with p-values; * = p < 0.05
# or, once the change is in the working tree:
pnpm fl sim compare --base origin/main --leaders all --bots boom,rush --seeds 20 --json
```

**Find the right value** (a sweep):

```sh
pnpm fl sim sweep --param units.hammer_tank.hp=200..400:50 --leaders terra,sylva --bots boom --seeds 20
```

**Degenerate strategies** (a round robin). Look for a bot or leader whose win-rate CI sits far from 50%. Look at
`bySlot` too: it should sit near 50/50. If it does not, there is a map, sim or bot asymmetry (see
[Starting-side bias](#starting-side-bias)).

```sh
pnpm fl sim batch --leaders all --bots rush,boom,turtle,terraformer,scripted --seeds 4 --json > rr.json
```

**Pacing vs GDD targets**: `aggregate.firstFight` reports the first fight against the ≤ 90 s target. `aggregate.pacing`
reports match length against the 12–15 min target; timeouts count as "longer". `tierTimesSec` gives the median time to
tier 2 and tier 3.

**Reproduce one interesting match**: `sim match --seed 37 --bots rush,turtle --replay --json > m.json`. The `replay`
field holds the full command log. `replayMatch(replay)` from the library re-simulates it and returns the same
`finalHash`.

### Starting-side bias

Known result, 2026-12-25: 600 `hard` mirror matches per map (all six leaders, 20 seeds from 5000, about ±4 points).
Slot 0 wins 52% on Sunlit Canyon and 45% on Crystal Marsh. The maps are exact mirror images; the starting squad is not
mirrored (`spawnSquad` in the sim). So do not read a result that has a leader or bot on one side only as a balance
signal.

### Library

```ts
import { runMatch, runBatch, aggregate, compare, sweep } from "@faultline/arena";

const r = runMatch({
  seed: 1,
  players: [
    { leader: "terra", bot: "boom" },
    { leader: "sylva", bot: "rush" },
  ],
});
const results = await runBatch(specs, { workers: 8, out: "results.jsonl" }); // workers: 0 = in-process
console.log(aggregate(results).byLeader);
```

To play a map file, call `await prepareMaps(specs)` or `await loadMap(path)` before `runMatch`. `runBatch` does this
for you. Map files need `@faultline/map`, which is loaded at runtime.

Overrides must name fields that exist: a misspelled key stops the run with an error that lists the valid ones. Lists such
as a power's `effects` are replaced whole, and keys inside them are not checked.

### JSON schema

`MatchSpec` (input; one per match):

| Field                        | Type                                 | Default        |                                                                           |
| ---------------------------- | ------------------------------------ | -------------- | ------------------------------------------------------------------------- |
| `seed`                       | int                                  | —              | Seeds the sim (map, combat, disasters) and every bot's own Rng            |
| `map`                        | `"procedural"` \| path               | `"procedural"` | A `.fmap` or `.json` FaultlineMap                                         |
| `players`                    | `{leader, bot, botParams?, team?}[]` | —              | 2+ players. Teams default to 0/1 in 1v1 and to `slot % 2` for even counts |
| `maxTicks`                   | int                                  | 18000          | When reached, the match ends as a draw (`reason: "timeout"`)              |
| `disasters`                  | `"off"` \| `"light"` \| `"chaos"`    | `"off"`        | Dynamic disasters. Stored in replays                                      |
| `contentOverrides`           | deep partial content                 | —              | e.g. `{ "units": { "hammer_tank": { "hp": 300 } } }`                      |
| `recordReplay` / `hashEvery` | bool / int                           | false / 0      | Command log / periodic state hashes. Hashing is off unless asked for      |
| `botInterval` / `inputDelay` | int                                  | 10 / 3         | Bot think period and lockstep scheduling delay, in ticks                  |
| `timelineEvery`              | int                                  | 400            | Timeline sample period (20 s)                                             |
| `tags`                       | object                               | —              | Echoed into the result. Sweeps store parameter values here                |

`MatchResult` (output; one JSON line per match in `--out` files):

- `winner` (team or `null` for a draw), `winners` (slots), `winnerLeaders`, `reason` (`elimination` | `control` |
  `timeout`)
- `disasters`: the mode played. `aggregate.disasters` lists the modes in a batch
- `endTick`, `simSeconds`, `wallMs`, `ticksPerSec`, `finalHash`, `hashes?`, `firstFightSec`
- `stats[]`, one per slot:
  - `supplyEarned`, `supplySpent`, `finalSupply`, `finalPop`, `kills`
  - `unitsBuilt`, `unitsLost`, `buildingsBuilt`, `buildingsLost`, each keyed by id
  - `damageByType`, `damageByUnit`, `damageByPowers`
  - `terraformEdits`, `terraformCells`, `powersCast` (by power id)
  - `tierTimes {t2, t3}` (in seconds), `firstPowerSec`, `controlCaptures`, `leaderPoints`
- `timeline[]`: every 20 s, `{t, players: [{supply, armyValue, pop, territory}]}`. `territory` is the number of
  control points held. Batches strip it unless you pass `--full`.
- `contentVersion` (for the patched content), `simVersion`, and `replay?`.

`aggregate(results)` produces the following. Mirror matches are excluded from the leader and bot rows; every rate
carries `{p, lo, hi}`, a Wilson 95% interval.

- `byLeader`, `byBot`, `bySlot`: `{games, wins, draws, p, lo, hi}`
- `leaderMatchups` and `botMatchups`: matrices of the same records
- `durationSec`, `firstFight`, `pacing`, `tierTimesSec`
- `units[id]`: `{built, lost, damage, supply, damagePerSupply}`. `supply` uses the patched costs.
- `perf`

`compare(a, b)` uses two-proportion z-tests for the win and draw rates and Welch t-tests for duration and first fight.
It lists the metrics with p < 0.05 in `significant`.

### Difficulties

`easy`, `normal`, `hard` and `brutal` are what players face. They are one brain (`bots/difficulty.ts`) with four
profiles (`bots/profiles.ts`), on the same information and economy: none gets extra supply or sight.

| Bot      | What it does                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `easy`   | One base, tier 1 infantry, leaves control points alone, first wave at 5 min, rare powers                                     |
| `normal` | Two bases, counters your army, holds and retakes points, falls back from lost fights, one more Dozer                         |
| `hard`   | `normal` plus tier 3, gunships, a second group from the side, more artillery and powers as soon as ready                     |
| `brutal` | `hard` that saves for its second base at once, attacks without splitting off cappers, and fields more artillery and aircraft |

A single knob can be overridden to measure it: `botParams: { profile: { retreatAt: 0 } }`.

### Bots

All bots are pure functions of `(BotView, {rng, params, mem})` and return `Command[]`. They are seeded per match and
slot. Unless a parameter is given explicitly, each numeric default is jittered by ±`jitter`% (default 15; set `0` to turn
it off), so seeds differ even on a fixed map. Each bot's think phase is also seeded.

| Bot           | Plan                                                                  | Params                                                                                |
| ------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `rush`        | Barracks first, then cheap waves at the enemy hub                     | `waveSize`                                                                            |
| `boom`        | Extractors and reactors, tier 2, expansion, then a tank army          | `attackTick`, `attackValue`, `earlyArmy`                                              |
| `turtle`      | Turrets and an anchor; holds at home and pushes late                  | `pushTick`                                                                            |
| `terraformer` | Dozers raise a high-ground plateau beside the lane; the army holds it | `dozers`, `maxDozers`, `guards`, `laneOffset`, `targetHeight`, `pushSize`, `pushTick` |
| `random`      | Random legal actions (fuzzing)                                        | —                                                                                     |
| `scripted`    | A JSON build order, then another bot takes over                       | `script: {steps, after}`                                                              |

A step in a scripted build order is one of: `{build}`, `{train, count}` (a unit id or a role), `{upgrade}`, `{expand}`,
`{attack}`, `{waitTicks}`, `{untilTick}`, `{terraform: {x, y, delta}}` or `{power}`.
