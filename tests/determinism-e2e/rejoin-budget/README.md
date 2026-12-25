# Rejoin measurements (ADR-0034, ADR-0036)

Opt-in: CI does not run them. Both measure, through the real api, relay, client and sim worker, the time from socket
open until a resuming player has control again: after a page reload ([below](#run)), and after a socket drop with the
page still open ([Socket drops](#socket-drops-adr-0036)). Do not run the two at once: they use the same ports.

## Requirements

- Linux with a user systemd session (`systemd-run --user`) and `taskset`, for the CPU-limited profiles.
- Go, and the browsers: `pnpm exec playwright install --with-deps chromium firefox webkit`.
- An otherwise idle machine. Free ports 4291 and 18890 to 18892.

## Run

The reload measurement:

```sh
pnpm --filter @faultline/determinism-e2e measure:rejoin                  # all of it: about 1 hour
pnpm --filter @faultline/determinism-e2e measure:rejoin --browsers chromium --groups 4000:1:full  # smoke: 4 minutes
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

## Socket drops (ADR-0036)

The acceptance run of [ADR-0036](../../../docs/adr/0036-keep-the-running-sim-across-a-socket-drop.md#verification),
measured as [ADR-0039](../../../docs/adr/0039-reconnect-on-a-new-path.md) §5 says:

```sh
pnpm --filter @faultline/determinism-e2e measure:rejoin-drop --max-outside-cpu 0.6   # about 1 hour
pnpm --filter @faultline/determinism-e2e measure:rejoin-drop --smoke                 # checks the tool: 1 minute
```

The quick run of ADR-0039 for repeated drops in Firefox, about 8 minutes:

```sh
pnpm --filter @faultline/determinism-e2e measure:rejoin-drop --browsers firefox --turns 400 --drops 40,3 --samples 8 --proxy-samples 0
```

Every 3 s sample must be inside its limits, with no AI takeover, and at least 6 of the 8 must follow a return on a new
path (`previousPath`; the summary counts them). With fewer and nothing else failed, the run decides nothing and is
repeated.

A page holds slot 0 of one live bot match and stays open. Its relay socket goes through a TCP proxy on port 18892
(`proxy.ts`); the bots connect to the relay directly. For each sample the proxy closes its listener and destroys the
page's connection, and after the drop it listens again on the same port. So new sockets are refused by the system, on
the path the client really uses, as when a network is down. A redirect in the page would not do: Firefox holds back a
path after failures on it, and a path nobody serves never has the success that clears this
([ADR-0039](../../../docs/adr/0039-reconnect-on-a-new-path.md)).

The tool exits non-zero if any sample could not be taken, is not the kept-sim path, or misses a limit:

| Limit                           | Drop        | Browsers                            |
| ------------------------------- | ----------- | ----------------------------------- |
| Open → control, at most 1 s     | 3, 10, 12 s | All                                 |
| Open → control, at most 1 s     | 30 s        | Firefox                             |
| Block end → open, at most 3.5 s | 3 s         | All                                 |
| Block end → open, at most 6 s   | 10, 12 s    | All                                 |
| Block end → open, at most 8 s   | 30 s        | Firefox (not sampled in the others) |

Any other drop given with `--drops`, such as 40 s, has no limit and is only recorded. The block end → open limits are
for the worst sample; they are in `limits.ts`.

| Option              | Default                   | `--smoke`  |                                                                                  |
| ------------------- | ------------------------- | ---------- | -------------------------------------------------------------------------------- |
| `--browsers`        | `chromium,firefox,webkit` | `chromium` |                                                                                  |
| `--turns`           | `30000`                   | `400`      | Match length at which sampling starts                                            |
| `--drops`           | `3,10,12`; Firefox `,30`  | `3,12`     | Seconds for which new sockets are refused; given, the same for every browser     |
| `--samples`         | `8`                       | `1`        | Per browser and drop length, against the limits                                  |
| `--proxy-samples`   | `3`                       | `0`        | The same under proxy B (`1core` above), with no limit                            |
| `--max-outside-cpu` | not limited               |            | As above                                                                         |
| `--force-rebuild`   | off                       |            | Removes `from` from the socket URL, so the page rebuilds: every sample must fail |

Anything less than the defaults' turns, samples, browsers and drop lengths is reported as "not an acceptance run".

**One match, one browser at a time.** Only one page can hold the slot, and pages running together would take CPU and GPU
from each other. So the browsers take turns on one match, which spends the 25 minutes of reaching 30,000 turns once. The
match plays on meanwhile, so the later browsers are sampled at more turns (recorded per sample). The kept path runs
only the missed turns, so the length matters little to it. The proxy B samples get a second match, started so that it
reaches 30,000 turns when the first is done with. A match ends at 72,000 turns: if waiting for a quiet machine takes
more than about 5 minutes in all, the last samples are not taken and the run fails.

**Control** is the first order the sim has run, sent after the successful socket open. From that open on, the page
calls `sim.send` with a one-cell terraform every 50 ms once the sim is level. The client drops it for as long as it
would drop a player's order (not connected, not level, AI in command), and the relay refuses it while the AI holds the
slot. The order has run when the sim worker reports its `terraform` event, accepted or not.

Times come from the page's clock, except the end of the block, which is the proxy's `listening` event: the two meet
through `performance.timeOrigin`. They are printed per sample, then as median and worst per browser and drop length:

| Field                                 | Meaning                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `openAfterBlockMs`                    | End of the block to the open of the socket that succeeded: the client's retry wait. |
| `path`, `previousPath`                | `/ws` or `new`: of that socket, and of the one with the last `welcome` before it    |
| `levelMs`                             | That open until the sim is level                                                    |
| `controlMs`                           | That open until the order has run. **At most 1000**, at the drops with a limit      |
| `claims`                              | The page's `caughtUp` claims: the checkpoint of each, and ms from that open         |
| `handBackMs`, `handBackTick`          | That open until the sim got the turn that gave the slot back, and that turn         |
| `firstOrderMs`                        | That open until the first order left the page                                       |
| `missedTurns`, `historyTurns`, `from` | What the sim lacked at the open, what arrived, and what the page asked from         |
| `rebuilds`                            | Rebuilds posted to the sim worker: must be 0                                        |
| `tookOver`                            | The AI got the slot. Sure after 12 s, never after 3 s, either way after 10 s        |
| `ordersSent`, `orderAccepted`         | Orders that left the page, and whether the sim accepted the one that ran            |
| `hashesChecked`                       | Checkpoints equal to the bots' sim                                                  |
| `outsideCpuBefore`, `outsideCpu`      | CPUs used by other processes before and during the sample                           |
| `failures`                            | Why the sample does not count. Its times stay out of the summary's figures          |

The JSON is `results/drop-<time>.json`.
