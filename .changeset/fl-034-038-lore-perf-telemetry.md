---
"@faultline/client": minor
"@faultline/devkit": minor
"@faultline/sim": patch
---

- Lore: add Faultline World & Lore Bible (`docs/design/LORE.md`) covering Kerra, Strata-Glass, Vanguard/Verdant factions, all 6 leaders, 18 units, 4 launch maps, future original factions, and the "Beyond the Seam" Universes Beyond crossover framework; display rotating Kerra field transmissions on the client boot screen.
- FL-034 / ADR-0024: add `units300` and `terraform_path_2tick` bench scenes to `fl bench sim --scene ... --json`, plus shared client `FrameStats` ring buffer and toggleable `PerfHud` (`?perf` / `F3`) with frame-time sparkline, reduced-motion toggle, and JSON export.
- FL-038 / ADR-0018: add schema-versioned (`v: 1`), zero-PII local `TelemetryLogger` with `dozerUsesPer10Min` gate metric computation, install-id rotation, and opt-in JSON export; include `contentVersion` in worker `ready` payload (no `SIM_VERSION` change).
