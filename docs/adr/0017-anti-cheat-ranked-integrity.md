# ADR-0017: Anti-cheat and ranked integrity

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

In deterministic lockstep (ADR-0010), every client simulates the full game state, fog of war included.
That means:

- **Map hacks are unpreventable on the client.** A modified client can render enemy units through fog.
  Browser JS cannot be made tamper-proof. Obfuscation only delays it.
- **State-changing cheats are mostly impossible.** A client that changes its own sim (more Supply,
  faster build) desyncs at the next hash compare and loses the match (ADR-0010 desync policy).
- **Command-level cheats are possible**: illegal commands (build without resources, cast an off-cooldown
  power, target outside range) are rejected by every sim deterministically. But inhuman input (scripted micro,
  perfect dodges) and *informed* commands (acting on hidden information) are valid commands.
- Lag-switching and stalling are handled by the relay clock (ADR-0010).

The GDD accepts map hacks for casual play and asks for server-side replay checks in ranked. The brief rules out a Go
re-implementation of the sim. Re-simulation uses the same TS sim in Node.

## Decision

### 1. Layered defence

| Layer | Where | Catches | Cost |
|---|---|---|---|
| L0 Sim validation | every client's sim | illegal commands: no-op'd deterministically and counted in `invalidCmdCount` | free |
| L1 Relay validation | Go relay | malformed frames, unknown cmd types, oversize payload, slot spoofing, rate abuse | ~µs per cmd |
| L2 Hash consensus | relay | modified sims (desync → outlier loses in ranked if a majority exists, else no contest) | free |
| L3 Headless re-sim | Node resim workers (ranked only) | impossible actions, information-leak heuristics, inhuman input | ~15–20 CPU-s per match |
| L4 Account trust | api | throwaway smurfs/cheaters, report abuse | DB |

### 2. Relay-side rules (L1)

- The client cannot choose its slot: the relay stamps `slot` from the authenticated connection.
- Rate limits per player: **≤ 20 commands per tick-bucket and ≤ 40 commands/s sustained** (token bucket, burst 60).
  The top 0.1% of human APM in RTS sits at ~600 APM = 10/s, so this is generous. Excess commands are dropped and counted.
- Size: a command is ≤ 64 B and a frame ≤ 4 KB. Unknown `cmdType` closes the connection with `BYE{PROTOCOL_ERROR}`.
- Structural checks without sim state: entity id counts ≤ 80 per selection command, coordinates inside map bounds,
  enum fields in range. The relay never needs sim state.
- Violations are recorded on the match record as `relay_flags` (counts by type).

### 3. Headless re-simulation (L3)

- At the end of every **ranked** match, api enqueues `resim{matchId}`. A Node 22 worker downloads the `.flr`,
  lazy-loads the sim for its `SIM_VERSION` (ADR-0013), and replays it with an **observer** module attached.
  The observer reads state each tick and never writes, so it cannot affect determinism. Throughput target: ≥ 50× real time per core (≤ 1 ms avg headless tick).
- The final hash must equal the relay-recorded hash quorum. A mismatch is impossible unless the relay is buggy, and pages on-call.
- **Heuristics** (each produces a score 0–1 with evidence ticks):
  - *Fog interaction rate*: commands targeting (attack, ability, artillery point) units or cells that were not
    visible to the player at command time. Humans do this through prediction, but the rate differs: flag when it is
    above 3σ over the rating-bracket baseline across ≥ 3 matches.
  - *Camera-free reaction*: a reaction to a hidden event within < 300 ms, repeated (e.g. pulling units exactly
    when an enemy ultimate's target is set out of vision).
  - *Inhuman input*: sustained > 15 commands/s, inter-command interval variance near zero, or perfect per-unit
    micro on > 20 units simultaneously.
  - *Scouting impossibility*: building counters to unscouted tech with consistent ≤ 5 s lead time.
- Scores are combined into `integrity_score` on the match. **No automatic bans from heuristics alone.** Above the
  threshold, the match goes to a review queue (with a replay link and `?pov=<slot>` deep link), and repeat flags across matches raise
  the account's review priority.
- Automatic action only for **deterministic proof**: L2 outlier in a majority (3v3/2v2) or a hash mismatch against a
  relay-confirmed majority. The result is a match loss plus a rating revert for opponents.

### 4. Account trust (L4)

- `trust_level` 0–3: guest new (0), guest with ≥ 10 completed matches and no flags (1), linked account (2),
  linked + 50 matches + low reports (3).
- **Ranked requires trust ≥ 1** (prevents instant throwaway cheating). Top-500 leaderboards require trust ≥ 2.
- Bans are by account. Device signals are limited to a privacy-safe, rotating, salted IndexedDB install id (ADR-0018).
  No fingerprinting.
- Reports from low-trust accounts weigh less. False-report rates lower a reporter's weight.

### 5. Things we deliberately do not do

- No client-side anti-cheat, obfuscation-as-security, or memory scanning. They are bypassable in the browser and hurt
  performance and privacy.
- No fog-filtered state per client (it would need a server-authoritative sim; ADR-0010 rejects that). We revisit only if
  ranked map-hacking becomes rampant (see below).

## Alternatives considered

- **Server-authoritative sim with per-client fog filtering:** Rejected. It fixes map hacks but costs ~100× the server CPU, adds
  latency, and needs a second implementation or a Node sim per match live. That is out of scope for a browser game at
  our scale.
- **Go re-implementation of the sim for re-sim:** Rejected. Two bit-identical sims would be a permanent tax. Node runs the
  real code.
- **Automatic bans on heuristic scores:** Rejected. False positives on strong players are worse than slower bans.
- **Client integrity attestation:** Not available in browsers in a meaningful form.

## Consequences

**Positive**
- Cheats that change state are self-defeating (desync = loss). Illegal commands do nothing.
- Ranked has an audit trail for every match, and the same replays feed balance data (ADR-0018).
- Low cost: re-sim at 50× means about 18 CPU-s per 15-minute match. 10k ranked matches/day ≈ 50 CPU-hours, about 2–3 cores.

**Negative**
- Map hacks remain possible in casual and are only *detectable*, not preventable, in ranked.
- Heuristic tuning needs labeled data (seeded with internal "known cheat" test clients).
- Human review is an operational cost. Mitigated by the trust gate and by focusing on high-rated matches.

## Verification

- Relay fuzz test (`go test -fuzz`) over the frame decoder: no panics and correct `BYE` codes.
- Red-team suite: a scripted map-hack bot (it reads hidden state and acts on it) plays 50 ranked test matches. Recall ≥ 80%
  at integrity threshold. 200 human-like bot and playtest matches give a false-flag rate ≤ 1%.
- Resim worker: 100% of ranked matches processed within 10 min of match end (p99); hash mismatch rate = 0.
- Rate-limit test: a client spamming 100 cmds/s has the excess dropped. Other players see no turn delay.

## Revisit when

- Confirmed map-hack prevalence above 2% of ranked matches in a rating bracket: consider server-sim fog filtering for top
  brackets or tournaments only.
- Browser platforms gain meaningful attestation.
- Esports or prize play starts (needs stricter identity and live observers).
