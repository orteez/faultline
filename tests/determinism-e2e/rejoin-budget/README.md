# Rejoin budget measurement (ADR-0034)

Opt-in: CI does not run it. It measures, through the real api, relay, client and sim worker, the time from socket open
until a resuming player has control again.

## Requirements

- Linux with a user systemd session (`systemd-run --user`) and `taskset`, for the CPU-limited profiles.
- Go, and the browsers: `pnpm exec playwright install --with-deps chromium firefox webkit`.
- An otherwise idle machine. Free ports 4291, 18890 and 18891.

## Run

```sh
pnpm --filter @faultline/determinism-e2e measure:rejoin                  # all of it: about 1 hour
pnpm --filter @faultline/determinism-e2e measure:rejoin --browsers chromium --groups 800:1:full   # smoke: 1 minute
```

`--groups` is a comma-separated list of `<turns>:<samples>:<cpu>[:norender]`. The default is
`30000:5:full,14400:3:full,14400:3:2core,14400:3:1core`. `--max-outside-cpu 1` makes each sample wait until other processes use at most one CPU. A sample more than 10% past
its target turn count is discarded, along with the rest of its group. Matches run in real time (20 turns a second), so a group of
30,000 turns takes at least 25 minutes. `norender` draws no frames, to show what drawing costs.

| `cpu`   | Browser process tree           |
| ------- | ------------------------------ |
| `full`  | Not limited                    |
| `2core` | Two cores, 66% CPU quota       |
| `1core` | One logical CPU, 33% CPU quota |

The limited profiles are proxies, not low-tier devices: the GPU is not limited. The script prints how long a
single-threaded loop takes under each, so that a run can be compared with another machine.

## Output

A table on stdout and `results/results-<time>.json` (not committed), with one record per sample. Keep the machine idle
and check `load1` in each record: a sample taken under other load is not comparable.
All times are milliseconds after socket open:

| Field            | Moment                                                        |
| ---------------- | ------------------------------------------------------------- |
| `rebuildStart`   | The client posts the rebuild to the sim worker                |
| `turnsDelivered` | The last turn of the history reaches the main thread          |
| `caughtUp`       | The worker has run the history                                |
| `control`        | The sim shows the player in control again (the budgeted time) |
| `shown`          | The first frame of the world after `control` is drawn         |

`turns` is how long the match was when the sample started. A group whose earlier groups overran samples later than its
target, so check it. `bareRebuildMsNode` is the step loop alone, in Node.

## The match

`bot-match.ts` plays a 3v3 on `overgrown-city` with the arena's `easy` bots. They stay at home and ignore control
points: unchanged bots mostly end a match long before 25 minutes. The browser takes slot 0 once it reaches the group's
turn count. Results and dates are recorded in
[ADR-0034](../../../docs/adr/0034-rebuild-online-resumes-from-tick-0.md#measured-rejoin-times-2026-12-24).
