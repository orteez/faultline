/**
 * Rotating Kerra field transmissions from docs/design/LORE.md shown on the boot screen.
 */
export const LORE_TIPS: readonly string[] = [
  "Kerra's Strata-Glass shifts in seconds — raise a 3×3 ridge before the fight for +20% range and -15% damage from below.",
  "Keel-Ridges never break. Follow the dark bedrock lanes when you need a supply route no Dozer can erase.",
  "Surface Strata-Core vents crust over after six minutes — fight for the middle shelf before your home pad runs dry.",
  "An Anchor Turret locks Strata-Glass for 15 m. Plant one before Terra or Vex redecorates your front lawn.",
  "Fewer bases focus Resonance Relay load: falling behind on structures boosts Leader Point gain by 25%.",
  "Every Faultline edit obeys Resonant Equilibrium — you can never wall a hub off completely.",
];

export function pickLoreTip(seed: number): string {
  const idx = (((seed >>> 0) % LORE_TIPS.length) + LORE_TIPS.length) % LORE_TIPS.length;
  return LORE_TIPS[idx] as string;
}
