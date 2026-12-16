# ADR-0004: Q16.16 fixed-point math, lookup-table trig and per-system PRNG streams

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0002](0002-monorepo-pnpm-typescript.md), [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0005](0005-ecs-data-layout.md), [ADR-0012](0012-data-driven-content-effects.md)

## Context

Lockstep (ADR-0003) requires bit-identical results in V8, SpiderMonkey and JavaScriptCore
on x86-64 and ARM. IEEE-754 `+ - * /` and `Math.sqrt` are correctly rounded and therefore
reproducible, but `Math.sin/cos/atan2/exp/pow/log/hypot` are "implementation-approximated"
by the ECMAScript spec and do differ between engines. Floats also invite subtle drift via
`Float32Array` round-trips, `toFixed`, and JSON. JavaScript has no native int64; BigInt is
10–100× slower and allocates. The sim must do ~400 entities × (movement + steering +
combat) per tick under 8 ms.

## Decision

**All sim-visible numbers are 32-bit integers.** Fractional quantities use signed
**Q16.16** stored in `number` (always `|0`-normalized) or `Int32Array`. Floats exist only
on the render side of the bridge (ADR-0006). All helpers live in `packages/fixed`.

**Formats and ranges.**

| Quantity | Format | Range / resolution |
| --- | --- | --- |
| Positions, distances, speeds | Q16.16 meters, m/tick | ±32,768 m, 1/65,536 m |
| Angles | BAM16 (`0..65535` = 0..360°) in `Uint16` | 0.0055° |
| HP, costs, counts | plain int32 | — |
| Percent / multipliers | Q16.16 (`0x10000` = 1.0) | |
| Cell coordinates | int (cell = 2 m) | maps ≤ 256×256 cells (512 m) |

**Multiplication without BigInt.** Split into 16-bit halves; every partial product is an
exact integer in float64 and the final `| 0` wraps mod 2³²:

```ts
export function mul(a: number, b: number): number {
  const ah = a >> 16, al = a & 0xffff;          // signed hi, unsigned lo
  const bh = b >> 16, bl = b & 0xffff;
  // (a*b) >> 16 = ah*bh<<16 + ah*bl + al*bh + (al*bl >>> 16), all exact
  return ((Math.imul(ah, bh) << 16) + ah * bl + al * bh + ((al * bl) >>> 16)) | 0;
}
export function div(a: number, b: number): number {   // a*65536 < 2^47: exact
  if (b === 0) return DEV ? fail("div0") : a >= 0 ? MAX : MIN;
  return Math.trunc((a * 65536) / b) | 0;              // IEEE division is correctly rounded
}
```

**Overflow rules.**
1. Release builds wrap (two's complement) and never throw: a wrap is deterministic, a
   throw in one client is a desync.
2. `DEV`/test builds use `mulChecked/addChecked` that assert the exact result
   fits int32 (test reference uses BigInt). Any overflow in tests fails CI.
3. Range comparisons go through `fx.withinRange(dx, dy, r)`: reject on `|dx|>r || |dy|>r`
   first, then compare `dx²+dy² ≤ r²`. The content validator caps every range/radius at
   **90 m**, so `2·90² = 16,200 < 32,767` and squares never overflow.
4. Accumulators that can grow (income totals, damage dealt stats) are plain int32
   integers, never Q16.16.

**Square root.** `isqrt32(n)` is the digit-by-digit (bit-pair) algorithm on uint32, ~16
iterations, no float. `sqrtQ(x)` normalizes `x` left by an even shift `s ≤ 16` until bit
30/31 is used, then returns `isqrt32(x << s) << (8 - s/2)` (≥ 15 bits precise).
`Math.sqrt` is correctly rounded in theory but stays banned in sim to keep one rule:
"no `Math.*` except the allow-list".

**Trig via lookup tables.** `sin/cos`: 4,096-entry `Int32Array` of Q16.16 over the full
circle, index `angle >>> 4` (16 KB). `atan2(y, x) → BAM16`: octant reduction + 1,025-entry
table on `min/max` ratio in Q10. Tables are generated once by `scripts/gen-luts.ts`
(high-precision series), committed as `src/lut/*.ts` integer literals, and their
xxhash32 is part of the `SIM_VERSION` manifest. CI regenerates and diffs them.

**Content numbers.** Authored decimals ("0.4", "12.5 m") are parsed from strings by
`fx.parse()` (integer arithmetic on digits) at content-build time; no JS float literal
ever reaches the sim (ADR-0012).

**PRNG: xoshiro128\*\*** (32-bit state words, `Math.imul` + rotates, ~2 ns/call),
seeded by splitmix32. All RNG state lives in a `Uint32Array` inside the `World`, so it is
hashed, snapshotted and restored with everything else.

```ts
export const enum Stream { Combat, Terrain, DisasterSchedule, DisasterFx, Spawn,
  MapGen, Ai0, Ai1, Ai2, Ai3, Ai4, Ai5, COUNT }
seedStream(world.rng, s, splitmix32(matchSeed ^ Math.imul(s + 1, 0x9e3779b9)));
rngInt(world.rng, Stream.Combat, n)   // unbiased [0,n) by rejection: limit = 2^32 - (2^32 % n)
```

Per-system streams mean adding a roll in AI code does not shift combat or disaster rolls:
smaller blast radius for balance patches and desync bisection. The disaster schedule is
pre-rolled from `DisasterSchedule` at tick 0 (fixed per match for ranked, per GDD).
Render-only randomness (particles, idle animation offsets) uses `Math.random` on the main
thread and never feeds back.

**Banned in `packages/sim` and `packages/fixed`** (outside `fixed/src/impl/`):

| Banned | Use instead |
| --- | --- |
| `Math.*` except `imul, clz32, abs, min, max, trunc` (ints only) | `fx.*` |
| `Math.random`, `crypto.getRandomValues` | `rngInt(world.rng, stream, n)` |
| `Date`, `performance`, `setTimeout`, `setInterval`, `queueMicrotask` | tick counter |
| `/`, `%` on non-int operands, `**`, non-integer numeric literals | `fx.div`, `idiv`, `fx.parse` |
| `Float32Array`, `Float64Array`, `parseFloat`, `toFixed`, `Number.EPSILON` | Int32 / Q16.16 |
| `for…in`, `Object.keys/values/entries` on records with numeric-like keys | typed arrays, explicit arrays |
| Iterating `Map`/`Set`/`WeakMap`/`WeakRef`, `FinalizationRegistry` in sim state | typed arrays, sorted index lists |
| `Array.prototype.sort` without a comparator, or comparators without an id tie-break | `sortBy(key, id)` |
| `Intl`, `toLocaleString`, `localeCompare` | byte comparison |
| Imports of `three`, DOM, or any npm package not on the sim allow-list | — |

**Enforcement, three layers.**
1. *Types:* sim projects compile with `lib: ["ES2022"]` (no DOM/WebWorker globals).
2. *Lint:* Biome overrides for `packages/{sim,fixed}/**`: `noRestrictedGlobals`
   (`Date, performance, setTimeout, setInterval, crypto, Float32Array, Float64Array, Intl`)
   and `noRestrictedImports` (`three`, anything not allow-listed).
3. *AST check:* `scripts/check-sim-purity.ts` (TypeScript compiler API, ~200 lines)
   flags member access `Math.<x>` outside the allow-list, `/` `**` operators, float
   literals, `for…in`, sort without comparator, and `for…of` over expressions typed
   `Map`/`Set`. Error message names this ADR. Escape hatch: `// sim-purity-ignore: <reason>`
   requires CODEOWNER review.

## Alternatives considered

1. **Plain float64 everywhere, ban only transcendentals.** *Rejected:* `+ - * /` are
   reproducible, but a single `Float32Array` store, a `toFixed`, or a sneaky `Math.sin`
   desyncs; "no floats" is a rule a linter can enforce, "careful floats" is not.
2. **BigInt / int64 fixed-point.** *Rejected:* 10–100× slower, allocates per op, cannot
   live in typed arrays without `BigInt64Array` conversions.
3. **WASM (Rust/C) sim with integer math.** *Rejected for v1:* adds a toolchain and a
   JS↔WASM bridge; the TS sim is also the ranked validator. Revisit if perf fails.
4. **Q24.8 or Q20.12.** *Rejected:* Q24.8 gives 4 mm resolution and poor speed
   precision at 20 Hz (slow units move < 1/256 m/tick); Q16.16 has ample range for
   512 m maps.
5. **PCG32.** *Rejected:* needs 64-bit state multiply (4 `imul` + carries per call);
   xoshiro128\*\* is native 32-bit and passes BigCrush for our purposes.
6. **One global RNG.** *Rejected:* any new roll anywhere changes every later outcome,
   making balance diffs and desync bisection much harder.

## Consequences

**Positive**
- Bit-identical math on every engine and CPU; desyncs reduce to logic bugs.
- Integers stay in V8 Smi/int32 fast paths; typed arrays need no conversion.
- Clear, mechanical rules agents can follow and CI can enforce.

**Negative / costs**
- Gameplay code is noisier (`fx.mul(a, b)` instead of `a * b`).
- 90 m range cap is a design constraint; long-range effects (Orbital Lance) must be
  modeled as lines/segments, not ranges.
- LUT precision (0.088° steps) is invisible at RTS scale but rules out smooth
  sub-degree physics.

## Verification

- `packages/fixed` property tests (Vitest, 10⁶ random pairs each): `mul`, `div`,
  `sqrtQ`, `atan2` match a BigInt/high-precision reference within documented error
  (`mul`/`div`: exact floor/trunc; `sqrtQ`: ≤ 2 ulp; `sin`: ≤ 0.0016).
- Cross-engine: the same test vectors run in Playwright Chromium/Firefox/WebKit and
  produce identical output hashes.
- `pnpm check:purity` on a fixture with each banned construct fails with the expected
  message; on `main` it passes with 0 ignores outside `fixed/src/impl/`.
- Micro-bench: `mul` ≥ 200 M ops/s in V8 on the reference laptop.

## Revisit when

- Maps larger than 512 m or ranges above 90 m are needed (consider Q20.12 positions).
- Profiling shows fixed-point overhead > 25% of tick time.
- A WASM sim is adopted (math moves into the WASM module).
