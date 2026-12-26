---
"@faultline/content": minor
"@faultline/arena": minor
---

Make Tier 3 super units achievable in late-game 1v1 matches and balance all six leaders across the starter maps:

- **Tier 3 & Super Units:** Lower Tier 3 reactor requirement from 4 to 3 (`reactorsForTier: [0, 2, 3]`) so two-base players can tech to Tier 3 without sacrificing an Extractor, Barracks, or Airpad; trim Tier 3 Hub upgrade time from 45 s to 35 s (`hubUpgradeTicks.t3: 700`); tune `vg_titan` (cost 1200 → 950 Supply, pop 16 → 14, HP 6000 → 6400) and `vd_leviathan` (cost 1200 → 950 Supply, pop 16 → 14, splashRadiusM 2 m).
- **Bot Late-Game Tech & Air:** Enable Tier 3 late-game upgrades and Super Unit saving/production across Normal, Hard, and Brutal bots (fixing the Foundry queue deadlock that blocked Titan/Leviathan training), mix mid/late-game Airpads + Gunships/Gliders into Normal bot play (~35% of expanded matches), and prevent build-order stalls when expansion pads run out of free resource nodes.
- **Leader Balance:** Redirect bot `Grow Forest` targeting onto Sylva's own engaged frontline instead of enemy clusters; tune Sylva (`forestHealPerSecond` 5 → 6, `sylva_grow_forest` 45 s / 10 m → 50 s / 9 m, `sylva_root_snare` 50 s / 50 CE / 6 m → 60 s / 55 CE / 7 m, `seed_pod` HP 400 → 430), Rook (`explosiveStructureDamagePct` 30% → 20%, `rook_airstrike` 120 dmg / 60 s / 60 CE / 60 m / 30 m → 95 dmg / 70 s / 65 CE / 52 m / 26 m, `rook_breach_charges` 300 dmg / 45 s / 40 CE → 240 dmg / 55 s / 45 CE, `drop_bunker` HP 1500 → 1250), and Terra (`terraformSpeedPct` 50% → 60%).
