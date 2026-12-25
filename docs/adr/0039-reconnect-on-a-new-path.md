# ADR-0039: Reconnect on a new path, so that Firefox does not hold the socket back

- **Status:** Accepted
- **Date:** 2026-12-25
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

## Decision

**The client will alternate between `/ws` and a path it has not used before, in all browsers, and the relay will serve
both. The drop measurement will cut the connection in a proxy instead of redirecting sockets in the page.**

### 1. Which path each attempt uses

A new path is `/ws/<n>`. `n` counts the new paths this page has used, from 1, and never goes back, so none is used twice.
It goes before any query: `wss://host/ws?region=eu` becomes `wss://host/ws/1?region=eu&match=…`.

| Attempt | Path |
| --- | --- |
| First attempt of `connect()`: a first join, or the resume after a reload | `/ws` |
| First attempt after losing a socket that had its `welcome`, or after a sim failure | `/ws` |
| Every later retry by timer | The other kind than the attempt before it |
| `networkBackOnline`, always, also in place of the first attempt | A new path |

- **Spectators** follow the same table. A failed ticket refresh opens no socket and does not count.
- **Nothing else changes:** retry times, `ATTEMPT_LIMITS_MS`, the 60 s of a first join, `hello`, `match` and `from`. The
  retry times still spread and slow the attempts, which is what RFC 6455 §7.2.3 asks for.
- **`online` always takes a new path** because it is the best sign that the network is back, and Firefox would hold `/ws`
  back (experiment 4). It does not advance the retry counter, so the table looks at the previous attempt, not at whether
  a retry is odd or even.

### 2. A relay or proxy that serves only `/ws`

It refuses new paths with 404. The client treats that as any failed attempt, and the next one by timer uses `/ws`. **Two
new paths never follow each other by timer, so nobody is locked out.** The cost is one wait between attempts: up to 2.5 s,
or 4–5 s once it has been failing for 30 s. An `online` event costs the same, where today it would connect at once in
Chromium. Several `online` events in a row each try a new path, and `/ws` follows when they pause for one wait. A proxy
that leaves the new path unanswered costs the attempt's limit (5, 10, then 15 s).

### 3. The relay

One more route, `GET /ws/{n}`, with the handler of `/ws`. `n` is not read. Checked in the code: the handler uses only the
query, no log line or metric contains the path, and the relay has no rate limit by path or address. This repository holds
only a Dockerfile, with no proxy configuration, path allow-list or CSP. An allow-list added later needs `/ws/*`, and a
proxy's access log will show more distinct paths.

### 4. Versions and deployment

This is a wire change. It needs no bump of `PROTOCOL_VERSION`: no frame changes, an old client on a new relay uses `/ws`
as before, and a new client on an old relay still gets in, only sometimes one retry later. That is close to
case (a) of ADR-0013 §2 as restated by ADR-0038, "an optional URL parameter", but a path is not a parameter, and an old
relay refuses it instead of ignoring it. So the rule needs a case of its own. Exact wording, to be added when the merges are
ordered:

> - **(d) A second path for an endpoint that exists,** which a client uses only in turn with the old path. An older relay
>   may refuse it: that costs a retry, never the connection
>   ([ADR-0039](0039-reconnect-on-a-new-path.md)). *Proof:* `WIRE.md` documents it, the handler and frames are the same on
>   both paths, and tests cover a new client with a relay that serves only the old path, and an old client with a new relay.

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

- **Why 8 s:** the worst of 16 was 4.1 s, but a held `/ws` attempt can add more. In a model of the client and
  Firefox, 3% of runs with 8 samples have one over 8 s with the remedy, and 99% without it.
- **Why only Firefox at 30 s:** in all three browsers it would add about 15 minutes, and the match would pass turn 68,000,
  after which the tool takes no samples.
- The 1.0 s from open to control of ADR-0036 still applies to the 3, 10 and 12 s drops it was set for. After 30 s the page
  has about 600 missed turns to run, so PR A only records that time, and PR B sets a limit for it from those figures.

## Alternatives considered

1. **Leave the client as it is** and only fix the measurement. *Rejected because* the wait is real from about 20 s on, and
   the remedy is one route and one small rule.
2. **A new path for every retry.** Better for long outages: 3.3 / 4.0 after 60 s, 8 samples. *Rejected because* a relay or
   proxy that serves only `/ws` would lock the player out.
3. **Use `/ws` less often once it has been failing for 30 s**, such as every fourth attempt. In the model, 60 s then costs
   2.3 / 5.0 instead of 5.2 / 14.9. *Not taken now because* it is only modelled, and slows the return on an old relay.
4. **Probe with `fetch`, then open the socket.** As fast as a new path. *Rejected because* it needs an HTTP address, a CORS
   or CORP header for pages under `COEP: require-corp`, a fallback when the probe fails, and one more round trip.
5. **Fewer attempts.** *Rejected because* the gaps between attempts are what the player waits for.
6. **Another host, port or transport, or an escaped form of `/ws`.** *Rejected because* the first three need new
   infrastructure or a second protocol, and the last relies on every proxy treating both forms alike.

## Consequences

**Positive**

- After 20 to 30 s, Firefox mostly returns as fast as after a short drop, and almost at once when it reports `online`.
- The tool measures what a player would meet.

**Negative / costs**

- After 60 s Firefox still needs 7.7 / 13.0 s, about half of today, because every second attempt can be held back.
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
- `measure:rejoin-drop --browsers firefox` passes, including the 30 s limit.

### Not verified

- Real networks: loopback only, without TLS or a proxy. This includes real loss of DNS, where the entry's key changes from
  the address to the host name.
- How often players lose the connection for 20 s or more.
- The rule in the real client. The experiments ran a copy of its schedule.

## Revisit when

- A run of the measurement misses a limit of §5.
- The relay's 10 s silence limit or the client's retry times change.
- Firefox changes the delay or what it is keyed by.
- No relay or proxy without `/ws/{n}` is left. Then alternative 2 is simpler and faster.
