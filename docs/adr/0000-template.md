# ADR-NNNN: <short imperative title>

- **Status:** Proposed | Accepted | Superseded by [ADR-XXXX](XXXX-title.md) | Deprecated
- **Date:** YYYY-MM-DD
- **Deciders:** <names or roles>
- **Related:** <links to ADRs, issues, PRs, GDD sections>

## Context

What forces are at play? State the problem, the constraints (perf budgets, browser
limits, determinism, team size, schedule) and the facts that make a decision necessary
now. Link the GDD section or bug that triggered it. No solution talk here.

## Decision

The choice, stated in one sentence first, then the specifics: numbers, data layouts,
interfaces, ownership. Prefer "we will X" over "we could X". Include a short snippet
when it removes ambiguity.

## Alternatives considered

1. **<Alternative A>** — what it is. *Rejected because* <concrete reason>.
2. **<Alternative B>** — what it is. *Rejected because* <concrete reason>.

## Consequences

**Positive**
- ...

**Negative / costs**
- ...

## Verification

How we will know the decision works. Each item must be checkable by CI, a benchmark or
a playtest gate, with a threshold. Example: "`pnpm bench:sim` p95 tick < 8 ms on the
reference laptop; fails CI if > 10 ms."

## Revisit when

Concrete triggers that would reopen this decision (a metric crossing a threshold, a
browser shipping a feature, a milestone gate failing).
