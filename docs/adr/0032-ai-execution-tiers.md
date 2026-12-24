# ADR-0032: Two AI tiers — in-sim takeover and host-side bots

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-AI, WS-SIM, WS-NET
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0010](0010-netcode-transport-relay.md) §4,
  [ADR-0019](0019-headless-arena-simulation.md), [ADR-0026](0026-authoritative-match-descriptor.md),
  [ADR-0033](0033-deterministic-fog-of-war.md)

## Context

Two AIs exist, and no ADR relates them:

- **Takeover AI** (`packages/sim/src/takeover-ai.ts`) is a sim system. It plays slots whose `aiControlled` flag was set by
  a relay-written `PlayerControl` command. It holds and defends.
- **Skirmish bots** (`packages/arena/src/bots`) are functions from a `BotView` to commands. They include the v0.4 ladder:
  easy, normal, hard and brutal. The arena runs them in Node. The browser runs them in the sim worker through
  `registerBotFactory`, for local matches only.

The split follows from accepted decisions. ADR-0010 needs takeover to happen on the same tick everywhere, so it must be
in the sim. ADR-0019 rejected bots as a sim system. Three things were still never decided:

- The shipped client now depends on `@faultline/arena`, a package ADR-0019 describes as Node-only. The browser-safe
  `@faultline/arena/bots` entry point makes this work, but nothing protects it.
- Bots cannot play online. The worker ignores `aiPlayers` in lockstep mode, so co-op vs AI (roadmap v0.4) is local only.
- It is unclear which AI should gain new behaviour. Every edit to the takeover AI needs a `SIM_VERSION` bump.

## Decision

**We will keep both tiers with fixed roles. The takeover AI is a minimal safety net inside the sim. All skill,
difficulty and personality live in host-side bots that act only by sending commands.**

| | Takeover AI | Host-side bots |
| --- | --- | --- |
| Purpose | keep an abandoned slot alive | opponents, co-op partners, balance runs |
| Runs in | every client's sim, same tick | exactly one host per bot |
| Output | direct state changes in the tick | `Command`s in a `TURN`, like a player |
| Arithmetic | ADR-0004 rules | floats allowed |
| In replays | recomputed from `PlayerControl` | recorded as commands |
| Changing it | bumps `SIM_VERSION` | no version bump |

1. **Takeover stays small.** It holds, defends, rebuilds basic production and trains starter units. It does not cast
   powers, expand or terraform, and it has no difficulty setting. Requests for a smarter one go to the bots.
2. **Package boundary.** `@faultline/arena/bots` is the only arena entry point that `apps/*` may import. It must load
   without any `node:` module. Arena's CLI, worker threads and statistics stay out of the client bundle.
3. **Online bots.** A slot with `controller: "bot"` in the descriptor (ADR-0026) is run by one connected client that the
   relay picks, the lowest human slot. The relay sends `botHost{slot, bot}` and accepts `SUBMIT` for that slot from that
   client only, with normal rate limits. If the host disconnects, the relay picks another, which starts a fresh bot from
   current state. If no human remains, the match is abandoned (ADR-0030).
4. **Unranked only.** The bot host could alter its bot, so bot slots are not allowed in ranked.
5. **Fairness.** Bots see only what `BotView` exposes. Once ADR-0033 lands that means fog-limited state. Difficulty may
   change build orders, reaction time and action rate. No level sees hidden information, and only Brutal may get economy
   bonuses (review R32). Any such bonus is a visible rule in the descriptor.

The takeover and bot tiers need no sim change now. `botHost` is a protocol addition that ships with online co-op.

## Alternatives considered

1. **Move the ladder into the sim.** Online bots would work with no host. *Rejected because* each tuning change would bump
   `SIM_VERSION`, invalidating replays and splitting matchmaking, and about 1,500 lines of bot code, written without the float rules, would have to meet
   the determinism rules.
2. **Run bots on every client and compare.** *Rejected because* bots keep private memory and use floats, so it creates a
   second thing that can desync.
3. **Run bots on a server.** *Deferred:* it needs a live sim per match. Worth revisiting if the resim workers (ADR-0017)
   have spare capacity.
4. **Replace the takeover AI with a bot on another client.** *Rejected because* control must change on an exact tick and
   work when only the opponent is left, who must not run your units.
5. **Create `packages/ai` now, as WORKSTREAMS sketches.** *Rejected for now because* the subpath export already gives a
   clean boundary, and moving files would add churn and no behaviour.

## Consequences

**Positive**

- Bots can be tuned weekly without touching replays or matchmaking.
- Online co-op reuses the player command path, so replays and spectating work unchanged.

**Negative / costs**

- When a bot host leaves, the new host's bot has no memory of the old plan and may change strategy.
- The bot host pays the bot's CPU cost, on top of its own sim.
- A dropped player is replaced by something much weaker than a Hard bot. That is intended, but players will notice.

## Verification

- Boundary test: bundle `@faultline/arena/bots` for the browser and fail on any `node:` import. Lint forbids other arena
  imports in `apps/*`.
- A local match with a Hard bot replays from its command log to the same `finalHash`, with no bot code loaded.
- Online co-op E2E on the real relay: 2 humans and 2 bots, kill the bot host at tick 400, while the bots are still
  building (at their population cap they go quiet). Another client takes over, both bot slots keep issuing commands,
  and hashes stay equal up to at least tick 2,000.
- Bot think time is ≤ 2 ms p95 per bot at 400 entities, measured in the worker.
- CI ladder check: Hard beats Easy, Brutal beats Easy and Brutal beats Hard, as `difficulty.test.ts` asserts today.

## Revisit when

- Co-op or bot backfill becomes ranked, or bot tampering shows up in reports.
- A second package outside `arena` needs to own bots. That is the time for `packages/ai`.
