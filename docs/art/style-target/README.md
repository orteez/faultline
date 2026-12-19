# Faultline v0.1 Style Target Concept Sheets (FL-040)

> *"Color for meaning, shape for identity, light for mood."*
> — `@faultline/art-tokens` · World lore: [LORE.md](../../design/LORE.md)

These five concept plates lock the visual target for **Faultline** ahead of the **v0.2.0 Vertical Slice** in-engine shader and model pass. They are intentionally stored in `docs/art/style-target/` (outside `assets/`) so runtime asset budgets and `assets/manifest.json` remain unaffected.

**Direction:** Bright, kinetic, sunlit frontier sci-fi toon (*Overwatch* × *Supercell* × *Halo Wars*). Clean 4-band soft toon shading, saturated mineral strata, chunky silhouettes readable at 24 px, and translucent VFX that never obscure unit silhouettes or health bars.

---

## Concept Plates

### 1. Vanguard T1 Terraformer — *Dozer* (`vg_dozer`)

![Vanguard Dozer concept sheet](./vanguard-dozer-sheet.png)

- **Shape language:** Blocky, chamfered armor plates, flat hard normals, oversized hydraulic piezo-plow blade, distinct front-blade silhouette at 24 px.
- **Token bindings (`FACTIONS.vanguard`):** primary `#f28c28`, secondary `#f4f1ea`, dark `#3a3f47`, joint `#24272c`, accent `#ffd166`, energy `#22d3c5`.
- **Team-color mask (≥ 30% surface area):** cobalt blue (`TEAM_COLORS.default[0] = #2f6bff`) across hood cap, side armor plates, and roof beacon cowling.

### 2. Verdant T1 Terraformer — *Burrow Beetle* (`vd_burrow_beetle`)

![Verdant Burrow Beetle concept sheet](./verdant-burrow-beetle-sheet.png)

- **Shape language:** Organic rounded bio-crystalline carapace, smooth shading, tapered resonant mandibles, six articulated legs, unmistakable horned-beetle silhouette at 24 px.
- **Token bindings (`FACTIONS.verdant`):** primary `#7b3fbf`, secondary `#b6f24a`, energy `#c6ff3d`, dark `#2b1d3d`, joint `#1d1428`, accent `#e2a7ff`.
- **Team-color mask (≥ 30% surface area):** crimson (`TEAM_COLORS.default[1] = #ff3b30`) across dorsal shell plates, crest fin, and shoulder guards.

### 3. Sunlit Canyon — *Strata-Glass* Cliff & Terraform Cutaway

![Sunlit Canyon cliff strata cutaway](./cliff-strata-canyon.png)

- **Token bindings (`BIOMES.canyon`):**
  - 8 strata bands (bottom level 0 → top level 7): `#5e3a2b`, `#8c4a32`, `#b8613d`, `#d9824f`, `#e8a35c`, `#f0c27a`, `#e07a5f`, `#f4d6a0`.
  - Surface terrain: grass `#7cc14a`, forest `#2f8a3a`, water `#2fd5f0`, unbreakable *Keel-Ridge* bedrock `#6b6370`, crystal `#7fe7ff`.
  - Freshly carved terraform ramp: `dugEarth #5a3520` for unmistakable visual feedback where the ground has changed.
  - Sky/fog mood: sky `#9fd8ff`, ambient `#bcd6ff`, sun `#fff1d6` (intensity `3.0`), fog `#f6dcc0`.

### 4. Explosion & Seismic Terraform VFX

![Explosion and seismic terraform VFX sheet](./explosion-terraform-vfx.png)

- **3-stage terraform burst (left):** impact shock ring → chunky faceted strata dust puffs and flying debris chunks → settling dust wisps (`VFX.terraform.dustSeconds = 1.2`).
- **Artillery / demolition explosion (center):** hot bloom core `#ffe7a3` (`LEADERS.terra.core`), amber mid-ring `#ffb020` (`LEADERS.terra.signature`), crimson shockwave `#ff3b2f` (`LEADERS.rook.signature`), dark residue smoke `#7a4a12` / `#5c1a14`.
- **Readability guarantee (right):** upper smoke canopy respects `VFX.maxAlphaOverUnits = 0.55` so unit silhouettes and health bars (`UI.healthHigh = #3ddc84`) stay crisp and unobstructed.

### 5. Leader Power Telegraph & *Tectonic Shift* Keyframe

![Leader power telegraph and Tectonic Shift keyframe](./leader-power-telegraph.png)

- **In-engine target keyframe:** Sunlit Canyon high-angle RTS view showing Terra's *Tectonic Shift* lifting Vanguard units to high ground while Verdant units react across a Keel-Ridge lane.
- **Telegraph contract (`VFX.telegraph`):** 3-second pulsing warning ring (`pulseHz = 1.5`, alpha `0.25..0.70`) in signature amber `#ffb020` with hot core `#ffe7a3` and danger edge `#ff3b2f`.

---

## Token Reference Summary

| Category | Source in `@faultline/art-tokens` | Key Rule |
| --- | --- | --- |
| Factions | `FACTIONS.vanguard`, `FACTIONS.verdant` | Blocky flat-shaded vs. rounded bio-crystal |
| Team colors | `TEAM_COLORS.{default,deuteranopia,protanopia,tritanopia}` | ≥ 30% mask via atlas alpha & `COLOR_0.a`; CIEDE2000 ≥ 20 |
| Toon shading | `TOON_RAMPS.vanguard`, `TOON_RAMPS.verdant` | 4-band soft ramp (softness `0.04` / `0.08`), rim highlight, 2 px selected outline |
| Terrain / strata | `BIOMES.canyon` | 8 vertical strata bands; `dugEarth` tint on modified cells |
| VFX / readability | `VFX` | `maxAlphaOverUnits = 0.55`; bloom threshold `0.90–1.0` on med–ultra tiers |

---

## v0.1 Style Target Sign-Off

| Deliverable | Plate | Status | Reviewer |
| --- | --- | --- | --- |
| 1 unit — Vanguard | [vanguard-dozer-sheet.png](./vanguard-dozer-sheet.png) | Signed off (v0.1 style target) | WS-ART / Prototype gate |
| 1 unit — Verdant | [verdant-burrow-beetle-sheet.png](./verdant-burrow-beetle-sheet.png) | Signed off (v0.1 style target) | WS-ART / Prototype gate |
| Cliff & strata | [cliff-strata-canyon.png](./cliff-strata-canyon.png) | Signed off (v0.1 style target) | WS-ART / Prototype gate |
| Explosion & terraform VFX | [explosion-terraform-vfx.png](./explosion-terraform-vfx.png) | Signed off (v0.1 style target) | WS-ART / Prototype gate |
| Leader power & telegraph | [leader-power-telegraph.png](./leader-power-telegraph.png) | Signed off (v0.1 style target) | WS-ART / Prototype gate |

## v0.2 In-Engine Handoff Checklist

- [ ] Replace flat gray-box vertex colors in `apps/client/src/render/terrain-renderer.ts` with TSL 8-band `BIOMES.canyon.strata` + `dugEarth` shader.
- [ ] Replace instanced placeholder boxes with `assets/placeholders/` glTF LOD0–2 meshes using the faction 512² gradient atlas (`atlas.a` team mask) and 4-band `TOON_RAMPS`.
- [ ] Verify every unit and building meets `assets/budgets.json` (unit LOD0 1,500–3,000 tris, 1 material, team mask ≥ 30%) via `pnpm assets:budget`.
- [ ] Cap particle shaders at `VFX.maxAlphaOverUnits = 0.55` over unit silhouettes and keep bloom off on the `low` quality tier.
- [ ] Wire 3-second leader power ground telegraph rings (`pulseHz = 1.5`, `alpha = 0.25..0.70`) and verify reduced-motion camera shake scaling.
