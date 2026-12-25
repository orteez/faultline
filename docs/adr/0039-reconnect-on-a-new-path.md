# ADR-0039: Reconnect on a new path, so that Firefox does not hold the socket back

- **Status:** Accepted
- **Date:** 2026-12-25
- **Amended:** 2026-12-25, because PR B failed its acceptance run: §1 and §2, and what follows from them. Amended and
  added parts are marked. An independent review accepted this with changes, all taken in. Its own real-Firefox run, with a
  stand-in for the client, had 24 of 24 returns after 3 s inside the limit, the worst 2173 ms
- **Deciders:** WS-NET
- **Related:** Amends [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md) §4 and corrects its "Measured
  (2026-12-25)"; [ADR-0037](0037-retry-a-first-connection-until-the-client-speaks.md) (first join),
  [ADR-0013](0013-versioning-and-release.md) §2 (wire changes), [ADR-0006](0006-sim-worker-and-render-bridge.md) (COEP)

## Context

ADR-0036 measured how long a page needs to open a new socket once the network is back. Firefox took 4.2, 9.6 and 6.9 s
(median) after drops of 3, 10 and 12 s, the others 2.3 s at worst. The relay gives a silent player's army to the AI after
10 s, and one 3 s drop in Firefox did end in a takeover.

There are two causes. **For drops up to 12 s it is mostly our measuring tool. For longer ones it is Firefox.**

### What Firefox does

Read in `WebSocketChannel.cpp`, on `main` (2026-12-25) and in 162.0.1, the version Playwright runs.

- After a failed connection, Firefox holds back the next one to the same **address, port, path and origin attributes**.
  The address is the resolved IP, or the host name when DNS fails or a proxy is used. The query string does not count.
- The first delay is 0.2–0.4 s. Each further failure multiplies it by 1.5, up to 60 s. It runs from the last failure.
- A successful open on that path deletes the entry. Otherwise it expires 60 s plus the current delay after the last failure.
- Closing a socket that is still connecting never makes a delay longer. A connection cut without a close frame counts as
  a failure.

### What the tool does

`rejoin-budget/drop.ts` refuses sockets by sending them to `/blocked`, which the relay does not serve. Those failures
collect on an entry that no success ever deletes, so the delay grows from sample to sample.

### Experiments (2026-12-25)

Firefox 162.0.1, loopback, the client's retry schedule, scripts not committed. Load was 14 to 30, much of it from other
work. End of outage to open, median / worst in seconds.

**1. The tool's method against a closed port.** Four sequences of four rounds per row, so not 16 independent samples:

| How sockets fail | 3 s | 10 s | 12 s |
| --- | --- | --- | --- |
| Sent to `/blocked` | 3.9 / 6.1 | 8.2 / 9.7 | 6.0 / 10.5 |
| Port closed | 0.9 / 1.6 | 0.7 / 3.1 | 2.3 / 4.1 |

**2. The real client and relay**, with blocked sockets sent to `/ws` without `match` (the relay answers 400), 4 samples
per drop, 400 turns: 0.9 / 2.7, 0.8 / 1.4 and 1.5 / 2.9, and no takeover after 3 s. **The run ended in FAIL:** one 12 s
sample needed 1050 ms from open to control, over the 1.0 s limit of ADR-0036, at a load of about 20. The idle re-run must
settle whether that was the load.

**3. Longer outages and the remedy.** Port closed, independent samples, each on its own address. 16 per cell, except that
"today" has 8 at 60 s and two runs at 30 s (16, then 8):

| Retries use | 12 s | 20 s | 30 s | 60 s |
| --- | --- | --- | --- | --- |
| `/ws`, as today | 1.5 / 4.4 | **3.7 / 8.8** | **7.8 / 14.2**, 10.2 / 13.9 | **14.6 / 28.6** |
| `/ws` and a new path in turn | 1.3 / 2.2 | 0.8 / 2.2 | 1.1 / 4.1 | 7.7 / 13.0 |
| The same, relay serves only `/ws` | 2.2 / 4.1 | – | 2.0 / 9.1 | – |

**4. The `online` event at the moment the network returns**, after 30 s, 16 samples per row:

| The attempt it triggers uses | Median / worst |
| --- | --- |
| `/ws`, as today | 6.6 / 13.5 |
| A new path | 0.1 / 1.7 |
| A new path, relay serves only `/ws` | 5.0 / 7.8 |

So the delay starts to cost between 12 and 20 s of attempts that fail quickly. The AI has the army by then, and the player
waits longer to take it back. If the network drops packets instead of refusing them, attempts hang, and the delay does not
grow.

### What PR B did (added 2026-12-25)

PR B (#63) built the first version of §1: every loss started on `/ws`, and retries then alternated. **It failed its
acceptance run and made repeated drops worse.** The full run on `1f492f6`, idle machine, real client and relay, 8 samples
per row, end of outage to open in Firefox:

| Drop | Median / worst, ms | Limit | Over it | AI took over |
| --- | --- | --- | --- | --- |
| 3 s | 6868 / 8443 | 3500 | 5 | **5 of 8** |
| 10 s | 3237 / 6196 | 6000 | 1 | 8 of 8 |
| 12 s | 2642 / 7976 | 6000 | 2 | 8 of 8 |
| 30 s | 3412 / 9106 | 8000 | 1 | 8 of 8 |

A direct comparison, 400 turns, drops of 30 and 3 s in turn, 5 samples each, in ms and in order:

| | After 30 s | After 3 s |
| --- | --- | --- |
| Before PR B (`2f1a824`) | 12549, 12828, 10030, 5100, 12390 | 897, 319, 224, 585, 937 |
| With PR B (`1f492f6`) | 2890, 1655, 1603, 52, 7266 | 694, 1893, 1492, **7733, 6306** |

**The cause.** Only a success on `/ws` deletes Firefox's entry for `/ws`. When the player returns on a new path, that
entry stays, with the delay it has grown to, for 60 s and more. PR B started the next loss on `/ws`, so a short drop after
a long one was held back for seconds. The two slowest 3 s samples each followed a return on a new path. The experiments
above missed this because every sample had its own address, and so never met an entry left by the sample before.

## Decision

**The client will retry on paths it has not used before while its last `welcome` came on one. Otherwise, and after 30 s
without success, it will alternate between `/ws` and a new path. This holds in all browsers, and the relay will serve
both. The drop measurement will cut the connection in a proxy instead of redirecting sockets in the page.**

### 1. Which path each attempt uses

A new path is `/ws/<n>`. `n` counts the new paths this page has used, from 1, and never goes back, so none is used twice.
It goes before any query: `wss://host/ws?region=eu` becomes `wss://host/ws/1?region=eu&match=…`.

*Amended 2026-12-25, for the reason given under "What PR B did".* The client remembers one thing: **whether its last
`welcome` came on `/ws` or on a new path.**

| Attempt | Last `welcome` on `/ws`, or none yet | Last `welcome` on a new path |
| --- | --- | --- |
| First attempt of `connect()`: a first join, or the resume after a reload | `/ws` | – |
| First attempt after losing a socket that had its `welcome`, or after a sim failure, whatever the clock says | `/ws` | A new path |
| Later retries by timer, while the 30 s clock below has not run out | The other kind than the attempt before | A new path |
| Later retries by timer, from then on | The other kind than the attempt before | The other kind than the attempt before |
| `networkBackOnline`, always, also in place of the first attempt | A new path | A new path |

- **Why the last `welcome` is enough.** After a `welcome` on `/ws`, Firefox has just deleted the entry for `/ws`, so
  starting there is safe. After one on a new path, the `/ws` entry may still be there, but the relay is known to serve
  new paths, so `/ws` is not needed.
- **State.** One flag in the client object, `/ws` at the start. Every `welcome` sets it, and `connect()` resets it. An
  `open` without a `welcome` does not change it. It is not stored: a reload starts again on `/ws`.
- **The 30 s clock** is the one that slows the retry times down (`disconnectedAtMs`, `SLOW_RETRY_AFTER_MS`). It starts at
  the first loss since a resume was last **answered**: `_reconnectAttempt` goes back to 0 at `resumeState`, not at
  `welcome`. So a socket lost between the two does not restart it. `restart()`, after a sim failure, never sets it, so there
  it can be old, or 0. That is why the first attempt ignores it. For the others, `openSocket()` reads it, after a
  spectator's ticket refresh, and not when the retry is planned.
- **Why `/ws` comes back at all:** so that a player gets back in if new paths stop working during a match (§2). By then
  the AI has had the army for 20 s, so a held attempt costs waiting and not control.
- **Why 30 s:** 20 s passes as often in the model and would shorten that player's wait from 31 to 21 s. At 15 s, only 73% of
  modelled runs pass. 30 s is the value tried in real Firefox, and the client has it already.
- **The first long outage in a page does not change.** Nothing has proved a new path yet, so it alternates as before.
- **Spectators** follow the same table. A failed ticket refresh opens no socket and does not count.
- **Nothing else changes:** retry times, `ATTEMPT_LIMITS_MS`, the 60 s of a first join, `hello`, `match` and `from`. The
  retry times still spread and slow the attempts, which is what RFC 6455 §7.2.3 asks for.
- **`online` always takes a new path** because it is the best sign that the network is back, and Firefox would hold `/ws`
  back (experiment 4). It does not advance the retry counter, so the table looks at the previous attempt, not at whether
  a retry is odd or even.

### 2. A relay or proxy that serves only `/ws`

It refuses new paths with 404. The client treats that as any failed attempt. It never gets a `welcome` on a new path, so it
always alternates, and the next attempt by timer uses `/ws`. The cost is one wait between attempts: up to 2.5 s,
or 4–5 s once it has been failing for 30 s. An `online` event costs the same, where `/ws` would connect at once in
Chromium. Several `online` events in a row each try a new path, and `/ws` follows when they pause for one wait. A proxy
that leaves the new path unanswered costs the attempt's limit (5, 10, then 15 s).

**If new paths stop working during a match,** after the client's last `welcome` was on one (added 2026-12-25): the player
is back on `/ws` about 30 s after the loss, 27.0 s after the end of a 3 s drop when tried. The AI holds the army
meanwhile. That `welcome` was on `/ws`, so the next loss starts there. A proxy that leaves new paths unanswered costs a few
seconds more, since attempts then hang for 5, 10 and 15 s.

**What can still keep a player out:**

- **A proxy that accepts `/ws/*` and later cuts it.** Every `welcome` on a new path sets the flag again, so the client
  goes back to new paths each time and may never settle on `/ws`.
- **`online` events that keep coming, closer together than one wait,** where only `/ws` is served. Each replaces the
  attempt on `/ws` that was due.
- **A relay replaced by an older one** has lost the match anyway (ADR-0036 §6). The player waits about 30 s for "Match not
  found".

All three should be rare, and none is handled.

### 3. The relay

One more route, `GET /ws/{n}`, with the handler of `/ws`. `n` is not read. Checked in the code: the handler uses only the
query, no log line or metric contains the path, and the relay has no rate limit by path or address. This repository holds
only a Dockerfile, with no proxy configuration, path allow-list or CSP. An allow-list added later needs `/ws/*`, and a
proxy's access log will show more distinct paths.

### 4. Versions and deployment

This is a wire change. It needs no bump of `PROTOCOL_VERSION`: no frame changes, an old client on a new relay uses `/ws`
as before, and a new client on an old relay still gets in, only sometimes one retry later. That is close to
case (a) of ADR-0013 §2 as restated by ADR-0038, "an optional URL parameter", but a path is not a parameter, and an old
relay refuses it instead of ignoring it. So ADR-0013 has a case (d) of its own. *Amended 2026-12-25:* its first version said
"only in turn with the old path" and "costs a retry", which is no longer exact. PR C replaces its first two sentences with:

> - **(d) A second path for an endpoint that exists,** if a client never depends on it alone: it uses the old path until
>   the new one has worked, and comes back to the old path when the new one stops working. An older relay may refuse the
>   new path: that costs waiting, never the connection.

**Deploy the relay first.** The other order works, with the cost of §2.

### 5. The measurement

- **A TCP proxy** in `drop.ts` stands between the page and the relay. The bots connect directly. During a drop it closes
  its listener and destroys the page's connection, and at the end it listens again. A socket then fails or succeeds by when
  it connects. The form without `match` decides when the page creates the socket, and so reads about double after 20 s
  (7.4 / 16.1).
- **A closed listener, not accept-then-reset.** The system refuses the connection itself, as in the experiments above.
  With accept-then-reset, TCP succeeds and the failure happens inside the browser's HTTP code, which is another case.
- **The end of the drop** is the proxy's `listening` event, compared with the page through `performance.timeOrigin`.
- **`resume.spec.ts`** uses the form without `match`. It checks facts, not times, and the relay answers 400 on both paths.

Limits for the worst "Block end → open", 8 samples per drop, `--max-outside-cpu 0.6`:

| Drop | Browsers | Limit |
| --- | --- | --- |
| 3 s | All three | 3.5 s |
| 10 and 12 s | All three | 6 s |
| 30 s | Firefox | 8 s, once the remedy is in |

*2026-12-25: these limits stay, although PR B missed them.* The old client met the 3 s limit in the comparison above, and
the amended rule met all four in the short runs under Verification, so nothing shows that one was wrong.

- **Why 8 s:** the worst of 16 was 4.1 s, but a held `/ws` attempt can add more. A first model said that only 3% of runs
  with 8 samples would have one over 8 s with PR B. **That was wrong,** because it left out repeated drops: the first full
  run had one of 9.1 s.
- **Why only Firefox at 30 s:** in all three browsers it would add about 15 minutes, and the match would pass turn 68,000,
  after which the tool takes no samples.
- The 1.0 s from open to control of ADR-0036 still applies to the 3, 10 and 12 s drops it was set for. After 30 s the page
  has about 600 missed turns to run, so PR A only records that time, and PR B sets a limit for it from those figures. (PR B
  set none. The run gave 490 / 635 ms, and PR C sets 1.0 s for it too.)

## Alternatives considered

1. **Leave the client as it is** and only fix the measurement. *Rejected because* the wait is real from about 20 s on, and
   the remedy is one route and one small rule.
2. **A new path for every retry.** Better for long outages: 3.3 / 4.0 after 60 s, 8 samples. *Rejected because* a relay or
   proxy that serves only `/ws` would lock the player out. *The amended §1 does this once a new path has worked, with `/ws`
   as a way back after 30 s.*
3. **Use `/ws` less often once it has been failing for 30 s**, such as every fourth attempt. *Not taken because* it slows
   the return when only `/ws` works, and the gain is uneven. In the model, for repeated outages and with the amended §1, it
   gives a median of 2.3 s instead of 9.1 s after 40 s, but 11.9 s instead of 3.6 s after 60 s.
4. **Probe with `fetch`, then open the socket.** As fast as a new path. *Rejected because* it needs an HTTP address, a CORS
   or CORP header for pages under `COEP: require-corp`, a fallback when the probe fails, and one more round trip.
5. **Fewer attempts.** *Rejected because* the gaps between attempts are what the player waits for.
6. **Another host, port or transport, or an escaped form of `/ws`.** *Rejected because* the first three need new
   infrastructure or a second protocol, and the last relies on every proxy treating both forms alike.

Considered on 2026-12-25 for the amended §1. "Runs that pass" is the share of modelled Firefox runs (8 rounds of
3, 10, 12 and 30 s) in which every sample is inside its limit. The model is described under Verification.

| Rule | Runs that pass | 3 s drop, median / 99th percentile |
| --- | --- | --- |
| PR B | 0% | 3.8 / 9.0 s |
| 7. Only the first attempt after a return on a new path is new, then alternate | 2% | 1.1 / 8.8 s |
| 8. Always start on a new path, then alternate | 3% | 1.0 / 8.7 s |
| 9. New paths, with every 4th attempt on `/ws` from the start | 5% | 0.8 / 2.5 s |
| 9. The same with every 8th | 90% | 0.8 / 2.2 s |
| **The amended §1** | **99%** | **0.8 / 2.2 s** |

7. **A new path for the first attempt only.** *Rejected because* the network is mostly still down at the first attempt,
   and the second one is then held back on `/ws`.
8. **Start every loss on a new path.** No state at all. *Rejected* for the same reason.
9. **A fallback to `/ws` from the start of an outage.** *Rejected because* it falls into drops of 10 to 30 s, where a held
   attempt costs up to 5 s. With every 4th attempt, 12 s drops suffer most. It would bring a player back 3 s after
   a 3 s drop when new paths stop working, instead of 28 s, but that case should be rare and drops are not.
10. **Delete the `/ws` entry after a return on a new path,** with a second socket on `/ws`. *Rejected because* only a
    successful open deletes it. The relay would have to accept a socket that is not a player's, for every return. That
    socket is itself held back, by up to the same delay, and the next drop may come first. Not tried.
11. **Back to `/ws` only,** as before PR B. *Rejected because* 30 s drops then cost 12.4 / 12.8 s again. It is what we do if
    PR C fails (Verification).
12. **Remember it for the whole page once a new path has worked,** also after a later `welcome` on `/ws`. It should
    help in long outages. *Rejected because* a player whose proxy stopped serving new paths would wait 30 s at every
    loss, not once.

## Consequences

**Positive**

- After 20 to 30 s, Firefox mostly returns as fast as after a short drop, and almost at once when it reports `online`.
- A short drop after a long one is a short drop again (amended §1). PR B had broken this.
- The tool measures what a player would meet.

**Negative / costs**

- After a first outage of 60 s, Firefox still needs 7.7 / 13.0 s, about half of what `/ws` alone needs, because every
  second attempt can be held back. If the last `welcome` was on a new path and `/ws` has no entry, the model gives
  2.5 / 4.5 s. After repeated outages of 60 s it gives 3.5 / 13.7 s.
- **Accepted: repeated outages of about 40 s are slower than with PR B.** They took 8.9 to 10.6 s in 16 of 17 samples of the
  reviewer's run. The model gives a median of 9.1 s, and 3.3 s with PR B. The AI already has the army by then, and it takes
  two such outages close together.
- If new paths stop working during a match, a return takes about 30 s, and in rare cases does not come (§2).
- **Accepted: a reload soon after a return on a new path,** or a new match soon after it. The client object is new and
  starts on `/ws`, but Firefox may still hold `/ws` back. Three such reloads took 20, 473 and 1413 ms to open. At worst the
  first attempt hangs for 5 s, and a new path follows 0.2 to 1.2 s later.
- **Two tabs of one Firefox wait for each other.** It opens one WebSocket at a time to an address, so a held attempt in one
  tab also delays the other. New paths do not change that.
- With a relay or proxy that serves only `/ws`, returns are slower in every browser (§2).
- **Accepted: a stall after six unanswered attempts.** Firefox allows six connections per host
  (`network.http.max-persistent-connections-per-server`), and closing a WebSocket before the server answers does not free
  its connection. After six such attempts against a server that accepts TCP but never answers, the next one waits.
  Raising the limit to 20 removed the stall, a new path did not. The client needs about 75 s plus the waits
  between attempts to get there.

## Verification

### PR A: measurement (first)

It comes first because the old tool cannot show the remedy's effect: it sends every blocked socket to `/blocked`, whatever
its path. PR A also records the "before" figures.

- The proxy, the limits and the 30 s drop in `drop.ts`; the form without `match` in `resume.spec.ts`; the tool's README.
- `resume.spec.ts` passes in three browsers: kept sim, only the missed turns, equal hashes.
- The full run of `measure:rejoin-drop` on an idle machine, **in all three browsers**, since the Chromium and WebKit figures
  came from the old method too. The 30 s drop is recorded without a limit. It must settle the 1050 ms of experiment 2.
- The new figures replace those in ADR-0036, with a note on why.

### PR B: remedy (relay route and client)

- **Go:** `/ws/3?match=…` seats a player and resumes one like `/ws`. The tests on `/ws` stay, for old clients.
- **Client unit tests**, fake sockets and clock: the path of every attempt in the table, for a first join, a resume, a
  spectator and a sim failure; `online` while waiting, while hanging and in place of the first attempt, each followed by
  `/ws`; `n` is never reused after a successful return; a relay URL with a query.
- **Real-relay browser test**, three browsers: new paths are refused, `online` fires, and the player still returns with the
  sim kept. A second case returns on a new path. Both check facts, not times.
- `WIRE.md` §1 documents the path, and ADR-0013 has case (d).
- `measure:rejoin-drop --browsers firefox` passes, including the 30 s limit. **It did not** (see "What PR B did").

### Evidence for the amended §1 (2026-12-25)

**The model** has the client's retry times and attempt limits, and Firefox's delays as described above,
with 5 to 6 s of connection between drops. It was checked against both runs with drops of 30 and 3 s in turn. For PR B it puts 62% of the 3 s samples over the limit (measured: 2 of
5, and 5 of 8 in the full run) and gives 3.9 / 9.0 s, median and 99th percentile. For `/ws` alone it gives 0.8 / 2.2 s
after 3 s, and none over the limit (measured: 0.6 / 0.9 s, none). **It is too kind to `/ws` alone after 30 s:** a median of
6.4 s, where 12.4 s was measured. So it is used to compare rules, not to predict times.

**The real client and relay** with the amended rule, through the proxy of §5, Firefox 162.0.1, 400 turns, idle machine.
The client change and the scripts were not committed. End of outage to open, in ms:

| Order of drops, rounds | 3 s | 10 s | 12 s | 20 s | 30 s | 60 s |
| --- | --- | --- | --- | --- | --- | --- |
| 3→10→12→30, 4 | 225, 801, 724, 860 | 291, 1837, 1271, 36 | 1634, 1669, 1797, 82 | – | 367, 620, 251, 365 | – |
| 30→3→10→12, 2 | 447, 1100 | 1420, 1976 | 689, 571 | – | 6152, 296 | – |
| 20→3, 5 | 1123, 425, 967, 1332, 781 | – | – | 2319, 1737, 653, 1803, 1089 | – | – |
| 12→60→3, 2 | 220, 812 | – | 1627, 299 | – | – | 460, 4203 |

- **40 samples, of which 33 have a limit, and none is over it.** The AI never took over after a 3 s drop (13 samples, the
  worst 1332 ms).
  From open to control took 537 ms at most.
- **Six of the 3 s samples followed a return on a new path,** the case PR B broke: 220 to 1332 ms. In the first two rows none
  did. After 30 s the next attempt is on `/ws`, so a 30 s drop mostly ends there, and that success clears the entry.
- **The 6152 ms** are the first long outage of a page, which alternates as in PR B. It is inside the 8 s, but not far.

**The same client with a proxy that refuses new paths** (404), so that only `/ws` works:

| New paths refused | Samples, ms |
| --- | --- |
| From the start; 3→12→30, 2 rounds | 3 s: 894, 1559. 12 s: 409, 2161. 30 s: 4390, 1006 |
| After two drops, last `welcome` on `/ws`; 12→30→3, first round before that | 3 s: 491, 757. 12 s: 174. 30 s: 7323 |
| **After a return on a new path;** 12→3, 4 rounds | The first 3 s drop: **27008**, and the AI took over. After it, 12 s: 2438, 3524, 3251. 3 s: 1390, 1410, 528 |

Every player got back in, and the long wait came once.

### The WebKit sample over 1.0 s

One WebKit sample after 12 s needed 1085 ms from open to control. The limit is 1000 ms, and the other 23 WebKit samples
needed 861 ms at most.

- **It is not the path.** The time starts at the open. WebKit's waits before the open were all inside their limits.
- **It is not other work on the machine.** Other processes used 0.00 CPUs during the sample.
- **It is not the missed turns.** The sim was level after 121 ms, as in the other samples. The rest of the time went by
  between that and the first order the sim ran, which needs the AI to hand the slot back.
- **The 1050 ms of experiment 2** did not come back: in the same run, Firefox needed 507 ms at most after 3, 10 and 12 s.
  That fits the load as its cause, but with this sample beside it, one clean run does not settle it.

**The limit stays, and the run counts as failed.** It is open as [FL-041](../plan/BACKLOG-v0.1.md#follow-ups), with the likely
cause that PR C's hand-back times point to.

### PR C: the amended rule

- **Client:** the table of §1, in `relay-client.ts`. The relay does not change.
- **New unit tests**, fake sockets and clock:
  - After a `welcome` on a new path: every attempt by timer is on a new path until the clock runs out. The next one is on
    `/ws`, and they alternate from there.
  - After a `welcome` on `/ws` that followed one on a new path: the first attempt is on `/ws`, then they alternate.
  - An `open` on either kind without a `welcome` changes nothing.
  - After a `welcome` on a new path, the first attempt is on a new path, whatever the clock says: after a sim failure more
    than 30 s after an earlier drop, after one with no earlier drop, and after losing that socket before its first
    turn with the clock past 30 s.
  - A spectator whose ticket refresh ends after the 30 s, though the retry was planned before: `/ws`.
  - New paths stop working after a `welcome` on one: back on `/ws` with the first attempt after 30 s, and the next loss
    starts on `/ws`.
  - `online` after a `welcome` on a new path, and a second `connect()`.
- **Unit tests in `relay-client.test.ts` that assert the old rule and must change.** With the amended rule tried in the
  client, these failed and the other 90 tests passed:
  - "starts again on /ws after %s loses a socket that had its welcome, on either path", for a player and a spectator.
  - "never uses a new path twice, after a return or in another client of the page". The rule it checks stays, but more
    new paths are used in between.
  - Two others still pass, but only because their last `welcome` was on `/ws`, and their names must say so: "takes /ws after a
    sim failure %s" and "never follows a new path with another by timer, over failures and hung attempts".
- **Real-relay browser test** (`resume.spec.ts`), three browsers. The case "a relay that serves only `/ws`" expects `/ws`
  right after `online`. That now holds only if the last `welcome` was on `/ws`, so the test must refuse new paths before
  the drops that come before it. Add one case: after a return on a new path, a quick drop returns on another new path with
  the sim kept. It checks facts, not times.
- **Tool:** the hand-back time and checkpoint per sample, the kind of path of each successful open, and the limit of 1.0 s
  from open to control after 30 s.
- **Words:** case (d) of ADR-0013 (§4), `WIRE.md` §1, the note in `server/README.md`, and the comment in `limits.ts`.

**Acceptance of PR C.** All three steps run **before the merge**, on the final commit of the PR with `main` merged in, on an
idle machine. A later change to the client's reconnect code, the relay's connection code or the tool means a new run.

1. `measure:rejoin-drop --browsers firefox --turns 400 --drops 40,3 --samples 8 --proxy-samples 0`: the case PR B broke. PR B
   would pass it in about 1% of runs. At least 6 of the 3 s samples must follow a return on a new path. With fewer, the
   run decides nothing and is repeated: in the model, 15% of runs with the amended rule. The 40 s
   samples are recorded without a limit.
2. The same with `--drops 30,3 --samples 5`, the comparison above, and with `--drops 60,3 --samples 3`. The 60 s samples are
   recorded without a limit.
3. `measure:rejoin-drop --max-outside-cpu 0.6`: the full run, all three browsers, all limits. Its Firefox figures replace those
   in ADR-0036.

For all three steps:

- **Every failure blocks the merge,** and so does a takeover after a 3 s drop, in any browser. The only exception is a
  sample over the limit from open to control: it gets a ticket (FL-041 for WebKit), and the run is still reported as failed.
- **Every sample is kept and reported,** also those of runs that were repeated.

**If PR C fails,** the client change of #63 is reverted, `online` on new paths included, and the rule is not tuned again.
Keeping only `online` is not safe: in the reviewer's model, 37% of the 3 s drops after a 12 s outage that `online` ended were
over the limit. The relay's route can stay. **Until PR C is merged, the client is not deployed from `main`.**

### Result of PR C (#66, commit `eb77e29`; step 1 on `f2f6afa`, the same code)

| Step | End of block → open, median / worst | AI takeovers | Result |
| --- | --- | --- | --- |
| 1: 40 s and 3 s, 8 each | 3 s: 771 / 988. 40 s: 9512 / 11052 | 0 of 8 after 3 s | passed |
| 2: 30 s and 3 s, 5 each | 3 s: 1101 / 1359. 30 s: 3215 / 5976 | 0 of 5 after 3 s | passed |
| 2: 60 s and 3 s, 3 each | 3 s: 915 / 1196. 60 s: 4949 / 9093 | 0 of 3 after 3 s | passed |
| 3: full run, Firefox | 3 s: 639 / 1729. 10 s: 846 / 1780. 12 s: 1432 / 2096. 30 s: 1533 / 1997 | 0 of 8 after 3 s | passed |
| 3: full run, Chromium and WebKit | 2119 at worst | 0 of 16 after 3 s | **3 WebKit samples over the control limit** |

- **The wait is fixed.** Step 3 counts as failed because of the WebKit samples, which is the one exception above (FL-041).
- **Step 3 did not test the case PR B broke.** By chance, every 30 s return in Firefox was on `/ws`, so none of the eight 3 s
  drops followed a return on a new path. Steps 1 and 2 did: 12 of their 16, 1196 ms at worst.
- **Deviation:** the project owner merged #66 after steps 1 and 2, while step 3 was running.

### Not verified

- Real networks: loopback only, without TLS or a proxy. This includes real loss of DNS, where the entry's key changes from
  the address to the host name.
- How often players lose the connection for 20 s or more.
- The amended rule with the `online` event in a real browser, and a short drop after a return on a new path in a long
  Firefox match.

## Revisit when

- A run of the measurement misses a limit of §5.
- The relay's 10 s silence limit or the client's retry times change.
- Firefox changes the delay or what it is keyed by.
- No relay or proxy without `/ws/{n}` is left. Then alternative 2 is simpler and faster.
- New paths are seen to stop working during matches. Then shorten the 30 s to 20 s, and handle the cases of §2.
