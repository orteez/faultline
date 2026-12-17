---

"@faultline/fixed": minor
"@faultline/sim": patch
---

fixed: add `distance(ax, ay, bx, by)` and `distanceSq(...)` (no int32 wrap on the delta, saturating at
`FIXED_MAX`) plus 10k-case property tests for sin/cos/tan/atan2/isqrt/sqrt/length (FL-004). Existing outputs and
the LUTs are unchanged.

sim (tests only): the determinism guard now also bans `for…in`, `Object.keys/values/entries`, float `Math`
constants, the remaining libm functions, `Date.*`, `performance.*`, `crypto.*`, `Intl`, `localeCompare`,
`toPrecision`/`toExponential` and more timers; host exemptions are per rule; each rule is self-tested (FL-014).
