# ADR-0026: One authoritative match descriptor builds every simulation

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** WS-NET, WS-SIM, WS-UX
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0010](0010-netcode-transport-relay.md),
  [ADR-0013](0013-versioning-and-release.md), [ADR-0027](0027-canonical-replay-container.md),
  [ADR-0028](0028-match-tickets-and-session-identity.md), finding F1 in the
  [architecture review](../design/arch-review-v0.4.md)

## Context

ADR-0003 defines a tick as a pure function of previous state, commands and seed. It never says where the *initial* state
comes from. Tick 0 depends on more than the seed: map cells, player count, each slot's leader and team, disaster mode,
biome, starting supply and rule flags.

Today the network agrees on only part of that. `welcome` carries `seed` and `playerCount`. Each client works out the
rest from its own URL in `apps/client/src/main.ts`:

- `buildTeamPlayers(count, playerLeader)` puts the **local** player's leader in slot 0, whichever slot the relay
  assigned, and invents leaders for the other slots.
- `?disasters=` and `?map=` are read locally. A map that fails to load silently becomes a procedural one.

Two clients that picked different leaders therefore simulate different games. With seed 7, the configs built by a Terra
player and a Mara player hash to `0xf4ed05e2` and `0xdb855e58` at tick 0. Changing only the disaster mode also changes
the tick-0 hash. Online play works only when both sides happen to choose the same options, and a player can never see
the opponent's real leader. The versions triple cannot catch this, because it covers code and content but not setup.

## Decision

**We will create one immutable `MatchDescriptor` per match. The api service freezes it at launch, the relay distributes
it, and it is the only input to `new Sim(...)` for online play, spectating and replays.**

```ts
interface MatchDescriptor {
  v: 1;
  matchId: string;
  versions: { sim: number; protocol: number; content: number };
  seed: number;                                   // u32, chosen by api (no longer by the relay)
  mode: "1v1" | "2v2" | "3v3" | "coop";
  map: { id: string; hash: number };              // FNV-1a 32 of the FMAP bytes
  slots: { slot: number; team: number; leader: string; controller: "human" | "bot"; bot?: string }[];
  rules: { disasters: "off" | "light" | "chaos"; startingSupply: number; allowUnitlessTerraform: boolean; fog: boolean };
}
```

1. **Ownership.** The type, its canonical encoding (UTF-8 JSON, sorted keys, integers only) and its FNV-1a hash live in
   `packages/protocol`, with a Go mirror and shared golden vectors. `packages/sim` does not import it. A pure function,
   `simConfigFromDescriptor(descriptor, map)`, does the mapping and is the only allowed caller of `new Sim` for these
   three paths. Biome and dimensions come from the map, never from the descriptor.
2. **Formation.** Leader choice moves into the lobby and queue requests. A lobby becomes *join → pick → ready → launch*.
   The descriptor is frozen at launch and tickets are issued only then (ADR-0028). Quick play freezes it when the match
   is formed.
3. **Distribution.** Each match ticket carries the descriptor under its signature, so the relay still needs no database
   call. The first valid ticket creates the room. A later ticket with a different descriptor hash is rejected.
   `welcome` returns the descriptor and drops `seed` and `playerCount`.
4. **Tick-0 handshake.** After building the sim, each client sends `HASH{tick: 0}`. The relay starts the turn clock only
   when all human slots agree. Any mismatch rejects the match with `setup_mismatch`, before a tick has run.
5. **No fallbacks online.** If the map is missing or its hash differs, the client fails with a clear error. It never
   substitutes a procedural map.
6. **Local play** builds a descriptor from the URL or menu and uses the same function, so there is one setup path. An
   unverified development relay (ADR-0028 §6) accepts the first joiner's descriptor.

This changes handshake fields, so it bumps `PROTOCOL_VERSION` to 3. Ship it in the same bump as ADR-0028 and ADR-0029.
It does not change the sim, so `SIM_VERSION` stays as it is.

## Alternatives considered

1. **Add `leaders[]`, `map` and `disasters` to `welcome` as loose fields.** *Rejected because* each new option would be
   another chance to forget one, and replays would still need their own copy of the list.
2. **Send setup as commands in turn 0.** *Rejected because* the sim allocates world, players and hubs in its constructor.
   Deferring that to a command would touch every system for no gain.
3. **Let the host client send its config to the others.** *Rejected because* the host could choose settings the others
   never agreed to, and ranked needs a neutral author.
4. **Add setup to the versions triple.** *Rejected because* the triple partitions matchmaking pools. Setup varies per
   match.

## Consequences

**Positive**

- Setup differences fail at tick 0 with a named reason instead of appearing as a "desync" 50 ticks later.
- Players see each other's actual leader and team.
- Replays, spectating and ranked re-simulation (ADR-0017) all get the setup data they currently lack.

**Negative / costs**

- Lobbies gain a ready/launch step and need state that updates while players wait.
- Tickets grow by roughly 0.5–1 KB.
- A protocol bump splits old and new clients, which is acceptable before the closed beta.

## Verification

- Property test: `simConfigFromDescriptor` gives the same tick-0 `stateHash()` for the same descriptor in Node, Chromium,
  Firefox and WebKit.
- E2E against the **real Go relay**: two clients with different leaders, maps from the lobby and disasters on run 1,200
  ticks with equal hashes. (`online-relay.spec.ts` uses a Node test double today and must not be the only coverage.)
- Negative test: a client with an altered map is rejected with `setup_mismatch` and no `TURN` is sent.
- Grep test: `apps/client/src` constructs a sim config only through `simConfigFromDescriptor`.

## Revisit when

- Players can use custom maps online. The descriptor then needs a way to fetch FMAP bytes by hash.
- A mode needs setup that changes after launch, such as drafting or late-joining slots.
