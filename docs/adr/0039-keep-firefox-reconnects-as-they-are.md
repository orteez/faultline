# ADR-0039: Keep Firefox reconnects as they are, and measure drops on the relay's own path

- **Status:** Proposed
- **Date:** 2026-12-25
- **Deciders:** WS-NET
- **Related:** [ADR-0036](0036-keep-the-running-sim-across-a-socket-drop.md) §4 and "Measured (2026-12-25)", which this
  corrects; [ADR-0037](0037-retry-a-first-connection-until-the-client-speaks.md) (first join),
  [ADR-0010](0010-netcode-transport-relay.md),
  [ADR-0006](0006-sim-worker-and-render-bridge.md) (COEP), [ADR-0013](0013-versioning-and-release.md)

## Context

ADR-0036 measured how long a page needs to open a new socket once the network is back. Firefox took 4.2, 9.6 and 6.9 s
(median) after drops of 3, 10 and 12 s, and 11.4 s at worst. Chromium and WebKit took 2.3 s at worst. The relay gives a
silent player's army to the AI after 10 s, so a 3 s outage seemed able to cost a Firefox player their army.

**Most of that wait came from the measuring tool, not from Firefox meeting a real outage.**

### What Firefox does

Read in `WebSocketChannel.cpp`, on `main` (2026-12-25) and in 162.0.1, the version Playwright runs. The delay code is the
same in both.

- After a failed connection, Firefox holds back the next one to the same **address, port, path and origin attributes**.
  The query string does not count.
- The first delay is 0.2–0.4 s. Each further failure multiplies it by 1.5, up to 60 s. It runs from the last failure.
- A successful open on that path deletes the entry. Otherwise it expires 60 s plus the current delay after the last failure.
- Closing a socket that is still connecting creates an entry if there is none, but never makes a delay longer. A cleanly
  closed socket counts as no failure. One cut off without a close frame does. So does one whose close frame gets no
  answer, 20 s later.
- The pref `network.websocket.delay-failed-reconnects` turns this off. A page cannot set it.

### What the tool does

`rejoin-budget/drop.ts` refuses sockets by sending them to `/blocked`, which the relay does not serve. The real path is
`/ws`. So the failures collect on an entry that no success ever deletes, and the next sample starts before it expires. The
delay grows from sample to sample. An attempt started just before the end of the block then waits on `/blocked` until the
client drops it after 5 or 10 s. The raw results show it: the first three samples of the first run took 0.5, 0.4 and 2.4 s,
the next three 6.2, 10.7 and 8.7 s.

### Experiments (2026-12-25, Firefox 162.0.1)

Throwaway scripts, not committed. A page ran the client's retry schedule (ADR-0036 §4) against a small local server.
Figures are from the end of the outage to the open, median / worst in seconds.

**1. The tool's method against a real outage.** Drops of 3, 10 and 12 s in turn on one page, 16 samples per cell:

| How sockets fail | 3 s | 10 s | 12 s |
| --- | --- | --- | --- |
| Sent to `/blocked`, as the tool does | 3.9 / 6.1 | 8.2 / 9.7 | 6.0 / 10.5 |
| Port closed, path unchanged | 0.9 / 1.6 | 0.7 / 3.1 | 2.3 / 4.1 |

**2. The real client and relay.** `measure:rejoin-drop` with one line changed, so that blocked sockets keep the path `/ws`
but lose `match` (the relay answers 400). 4 samples per drop, 400 turns, on a machine that was also running experiment 4:
**0.9 / 2.7, 0.8 / 1.4 and 1.5 / 2.9**. No 3 s drop led to an AI takeover.

**3. Longer outages and the possible fixes.** Port closed, 8 samples per cell, each on an address of its own:

| Retries use | 3 s | 10 s | 12 s | 30 s | 60 s |
| --- | --- | --- | --- | --- | --- |
| A socket on `/ws`, as today | 0.5 / 1.7 | 1.7 / 3.9 | 1.1 / 2.5 | **10.2 / 13.9** | **14.6 / 28.6** |
| `fetch` until it works, then a socket | 1.0 / 1.5 | 1.1 / 1.8 | 0.8 / 2.1 | 0.6 / 2.0 | 2.5 / 4.2 |
| A socket on a new path each time | 0.7 / 1.4 | 1.3 / 2.1 | 1.2 / 1.8 | 0.7 / 1.9 | 3.3 / 4.0 |

**4. An outage that drops packets instead of refusing them.** 6 samples per cell on `/ws`. Attempts hang and the client
abandons them, so the delay does not grow. After 30 s, Firefox took 0.1 / 8.4 and Chromium 7.5 / 8.1. That wait is TCP
repeating its first packet, and it is not special to Firefox.

So the delay costs little up to 12 s. It costs 10 s or more after about 30 s of attempts that fail quickly. By then the AI
already has the army, and the player waits longer to take it back.

## Decision

**We will not change how the client reconnects. We will fix the measurement, record the true figures, and keep a small,
tested remedy ready for long outages.**

1. **Client and relay stay as they are.** That covers the retry times, `ATTEMPT_LIMITS_MS`, `networkBackOnline` and the
   first join of ADR-0037. There is no HTTP probe and no user-agent check.
2. **The tool blocks on the relay's own path.** In `drop.ts`, a blocked socket keeps its URL without `match`. The relay
   refuses it with 400, and Firefox counts the failure where a real one would count. `real-relay/resume.spec.ts` uses
   `/blocked` too and gets the same change.
3. **ADR-0036 is corrected when this is accepted.** Its Firefox figures for "End of block → open" are replaced by a new
   run, with a note on why. Its "Open → control" figures start at the open and are not affected by this.

No wire byte, JSON field or URL changes. `PROTOCOL_VERSION`, `SIM_VERSION` and `CONTENT_VERSION` stay. There is no deploy
order.

### The remedy, if it is needed

Use a new path for some retries, so that Firefox finds no old entry:

- The relay also serves `GET /ws/{n}`, with the same handler as `/ws`, and ignores `n`.
- The first attempt and every odd retry use `/ws`. Every even retry `n` uses `/ws/<n>`. This holds for first joins,
  resumes and `networkBackOnline`, in all browsers.
- An older relay, or a proxy that only passes `/ws`, fails the even retries. The odd ones still work, so nobody is locked
  out. Deploy the relay first all the same.
- The retry times still spread and slow the attempts, which is what RFC 6455 §7.2.3 is for.
- No frame changes, so by the precedent of `from` (ADR-0036) `PROTOCOL_VERSION` stays.

Experiment 3 used a new path for every retry. The alternating form is not measured. Measure it before accepting it.

## Alternatives considered

1. **Build the remedy now.** *Rejected because* the reason to act was the 3 s outage, and there it gains nothing. It adds
   a route and a retry rule for a case whose frequency we do not know.
2. **Probe with `fetch`, then open the socket.** It works as well as a new path. *Rejected because* it needs much more:
   - an HTTP address derived from the relay URL, which a proxy may not serve;
   - a header on the relay. Our site is planned with `COEP: credentialless` (ADR-0006), where a `no-cors` fetch works
     without one. The dev server's `FAULTLINE_COI=1` uses `require-corp`, where Firefox blocked it. A `cors` fetch with
     `Access-Control-Allow-Origin` worked under both;
   - a fallback to a plain socket when the probe fails, which brings the failures back, and a rule for captive portals,
     whose answer a `no-cors` probe cannot tell from the relay's;
   - one more round trip on each return, and one more request per retry from every client of a relay that restarts.
3. **Fewer or later attempts.** *Rejected because* fewer failures mean longer gaps, in every browser, and the gaps are
   what the player waits for.
4. **Another host or port.** *Rejected because* it needs more certificates, DNS and firewall rules than a path does.
5. **An escaped form of the same path** (`/%77s`). Firefox does give it an entry of its own (tested). *Rejected because*
   it relies on every proxy treating the two alike, and a reader would not expect it.
6. **Another transport for the return** (WebTransport, HTTP streaming). *Rejected because* it is a second protocol to
   build and run (ADR-0010) for a wait that a path avoids.

## Consequences

**Positive**

- No new code on the recovery path, and nothing to deploy.
- The tool measures what a player would meet, so a real regression in Firefox will show.

**Negative / costs**

- After about 30 s or more of quickly failing attempts, a Firefox player waits longer than others: 14.6 s in the median and 28.6 s at
  worst after 60 s. The `online` event does not help, because Firefox holds that socket back too.
- The published figures of ADR-0036 must be corrected.

## Verification

- **Build plan**, one small PR: change the two blocking lines, run the measurement, correct ADR-0036 and the README of
  `rejoin-budget`.
- **Re-measure** on an idle machine with
  `pnpm --filter @faultline/determinism-e2e measure:rejoin-drop --browsers firefox`. Expected: no 3 s sample with an AI
  takeover, and a worst "Block end → open" of at most 5 s for each drop length.
- **Real-relay browser test**, in three browsers: `resume.spec.ts` passes with the new blocking. It checks facts (kept
  sim, missed turns only, equal hashes), not times.
- **If the remedy is built:** unit tests with fake sockets for the path of each attempt (first join, resume, `online`);
  a Go test that `/ws/3` seats a player like `/ws`; a browser test where `/ws/<n>` is refused and the player still
  returns; and the measurement again with a 30 s and a 60 s drop.

**Not verified**

- Real networks. All outages here were made on one Linux machine over loopback, without TLS or a proxy.
- How often players lose the connection for 30 s or more.
- **An open question:** when a server accepted the TCP connection but never answered the upgrade, and the page abandoned
  six or more such attempts in a row, Firefox's next socket to that host did not open within 20 s. Five were harmless, a
  `fetch` still worked, and Chromium was not affected. The client would need about 75 s to abandon six. We do not
  know the cause, nor whether a new path would help.

## Revisit when

- The new measurement misses the limits above, or a 3 s drop in Firefox leads to an AI takeover.
- Players or relay logs show outages of 30 s or more followed by a slow return in Firefox. Then build the remedy.
- The relay's 10 s silence limit gets shorter, or the client retries more often.
- Firefox changes the delay or what it is keyed by.
