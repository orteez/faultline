# ADR-0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [0000-template.md](0000-template.md), [README.md](README.md)

## Context

Faultline is built by a small team plus parallel AI agents ("swarm") working on the same
monorepo. Many choices are load-bearing and hard to reverse: determinism rules, the
lockstep model, fixed-point formats, binary protocol layout, versioning. A wrong guess
here breaks replays, desyncs matches across browsers, or forces a rewrite of the sim.

Without a written record:

- Agents and contributors re-litigate settled questions ("why not just use floats?").
- Code review cannot tell a deliberate constraint from an accident.
- When a decision is reversed, nobody knows which code depended on it.

We need a lightweight, grep-able, versioned log that lives next to the code and is
reviewed in the same pull requests as the code.

## Decision

We keep Architecture Decision Records in `docs/adr/` using a MADR-lite format
([0000-template.md](0000-template.md)) and the index in [README.md](README.md).

**When an ADR is required.** Write one (before or in the same PR as the code) when a
change does any of the following:

| Trigger | Example |
| --- | --- |
| Affects determinism or bumps `SIM_VERSION` | new PRNG stream, change in system order |
| Changes a wire or file format | new command opcode, replay header field |
| Adds a runtime dependency > 20 KB gz, or any dependency to `packages/sim` / `packages/fixed` | adding a physics library |
| Moves a performance budget (ADR-0015) | raising sim tick p95 from 8 to 10 ms |
| Introduces a new service, datastore or third-party vendor | analytics SDK, Redis |
| Changes a cross-package boundary or the repo layout | new package, new import direction |
| Is expensive to reverse (> 1 week of rework) | renderer choice, ECS layout |

Not required: bug fixes, refactors that keep interfaces, content/balance tuning (that
is data, see ADR-0012), dependency patch bumps.

**Numbering.** Four digits, zero-padded, monotonically increasing, never reused:
`NNNN-kebab-case-title.md`. Claim the next number by adding the row to
[README.md](README.md) in your PR. If two PRs collide, the later-merged one renumbers.
`0000` is reserved for the template.

**Statuses.**

```
Proposed ──accept──▶ Accepted ──replace──▶ Superseded by ADR-XXXX
    │                   │
    └──reject──▶ Rejected └──retire──▶ Deprecated
```

- **Proposed:** open in a PR, under discussion. Code depending on it may be drafted
  but not merged to `main`.
- **Accepted:** merged. The decision is binding; code review enforces it.
- **Superseded:** a newer ADR replaces it. The old file stays; its status line links
  forward, and the new ADR links back in "Related". Never delete or rewrite history.
- **Rejected / Deprecated:** kept for the record so the question is not reopened blind.

Accepted ADRs are **immutable in substance**. Typos, links and "Revisit when" notes may
be edited; a changed decision needs a new ADR.

**Linking from PRs and code.**

- The PR template has a field `ADRs:`; list every ADR the PR implements or touches
  (`ADRs: 0004, 0005`). "none" is a valid answer and reviewers challenge it.
- Commits use conventional commits; a decision-bearing commit references it in the
  footer: `Refs: ADR-0008`.
- Code that exists *because of* an ADR cites it in a comment at the enforcement point,
  e.g. `// ADR-0004: no float math in sim; use fx.mul`.
- Lint rules and CI checks that enforce an ADR name it in their error message.

**Required sections.** Context, Decision, Alternatives considered (each with why
rejected), Consequences (positive and negative), Verification (concrete, measurable),
Revisit when. Target 80–200 lines. Numbers beat adjectives.

**Ownership.** The author owns the ADR until Accepted. Thereafter the owner of the
affected package (CODEOWNERS) owns follow-ups. Any contributor or agent may open a
superseding ADR.

## Alternatives considered

1. **Wiki / Notion / external doc.** *Rejected:* drifts from the code, not reviewed in
   PRs, invisible to agents working in the repo, not versioned with releases.
2. **Full MADR or Nygard template.** *Rejected:* more ceremony than a small team needs;
   our extra "Verification" section matters more than "Decision drivers" boilerplate.
3. **Design notes only inside the GDD.** *Rejected:* the GDD describes the game, not
   engineering trade-offs; mixing them makes both harder to maintain.
4. **No formal process, rely on PR descriptions.** *Rejected:* PR text is not
   discoverable by path and cannot be superseded explicitly.

## Consequences

**Positive**
- New contributors and agents ramp up by reading ~18 short files instead of chat logs.
- Determinism and protocol changes get an explicit review gate.
- Each decision carries a test or metric, so it can be proven wrong.

**Negative / costs**
- 30–90 minutes of writing per decision.
- Risk of ADRs going stale if "Revisit when" triggers are ignored; mitigated by a
  quarterly ADR review at each minor-version milestone (v0.2, v0.3, ...).

## Verification

- CI job `adr-lint` (a ~50-line script in `scripts/check-adrs.ts`) fails if: a file in
  `docs/adr/` does not match `^\d{4}-[a-z0-9-]+\.md$`; a number is duplicated; a file is
  missing from the README index; a required heading is missing; status is not one of
  the allowed values.
- PR template check: PRs touching `packages/sim`, `packages/fixed`, `packages/protocol`
  or `server/internal/protocol` without an `ADRs:` line get a bot comment.
- At each milestone gate, count decisions made without an ADR found in review; target 0.

## Revisit when

- The team grows past ~8 engineers and needs an RFC stage before ADRs.
- More than 25% of ADRs are Superseded within one milestone (decisions too hasty).
- Tooling (e.g. a docs site) makes a different storage format clearly better.
