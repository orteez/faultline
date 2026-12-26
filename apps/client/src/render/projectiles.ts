/**
 * How each weapon's shot looks. The sim applies damage at once; the flight is decoration between the muzzle and
 * the target. Data built once from content, three-free.
 */
import { BUILDINGS, type DamageType, UNITS } from "@faultline/content";
import { DEFAULT_TUNING, EntityType, TICK_MS } from "@faultline/sim";

export interface Projectile {
  /** Seconds between this attacker's shots, from its weapon. */
  readonly intervalSec: number;
  /** Flight time: `minSec` plus distance over `speed` (m/s), at most `maxSec`. */
  readonly minSec: number;
  readonly maxSec: number;
  readonly speed: number;
  /** Arc height as a share of the distance. */
  readonly arc: number;
  /** Drawn length (m) and thickness (times the tracer's). */
  readonly length: number;
  readonly width: number;
  /** How far ahead of the attacker's middle the muzzle is (m). */
  readonly reach: number;
  readonly damage: DamageType;
  readonly heavy: boolean;
  /** Its arrival kicks the camera. */
  readonly shakes: boolean;
}

type Look = Omit<Projectile, "intervalSec" | "damage">;

const BULLET: Look = {
  minSec: 0.11,
  maxSec: 0.24,
  speed: 220,
  arc: 0,
  length: 3.4,
  width: 1,
  reach: 0.6,
  heavy: false,
  shakes: false,
};
const SHELL: Look = {
  minSec: 0.08,
  maxSec: 0.4,
  speed: 110,
  arc: 0.02,
  length: 2,
  width: 2.4,
  reach: 1.8,
  heavy: true,
  shakes: false,
};
const ROCKET: Look = {
  minSec: 0.15,
  maxSec: 0.6,
  speed: 60,
  arc: 0.07,
  length: 1.5,
  width: 1.8,
  reach: 0.6,
  heavy: false,
  shakes: false,
};
const LOB: Look = {
  minSec: 0.45,
  maxSec: 1.1,
  speed: 80,
  arc: 0.3,
  length: 1.1,
  width: 3.6,
  reach: 1.2,
  heavy: true,
  shakes: true,
};
const BEAM: Look = {
  minSec: 0.11,
  maxSec: 0.11,
  speed: 1,
  arc: 0,
  length: 60,
  width: 1.1,
  reach: 1,
  heavy: false,
  shakes: false,
};
const GLOB: Look = {
  minSec: 0.14,
  maxSec: 0.55,
  speed: 70,
  arc: 0.1,
  length: 1.7,
  width: 1.4,
  reach: 0.8,
  heavy: false,
  shakes: false,
};

function unitLook(role: string, damage: DamageType): Look {
  if (role === "artillery") return LOB;
  if (damage === "energy") return BEAM;
  if (damage === "acid") return GLOB;
  if (role === "mainTank" || role === "super") return SHELL;
  return damage === "explosive" ? ROCKET : BULLET;
}

function make(look: Look, damage: DamageType, attackTicks: number): Projectile {
  return { ...look, damage, intervalSec: Math.max(2, attackTicks) * (TICK_MS / 1000) };
}

const FALLBACK = make(BULLET, "ballistic", 10);

const BY_UNIT = UNITS.map((u) => make(unitLook(u.role, u.damageType), u.damageType, u.attackTicks));

const BY_BUILDING = BUILDINGS.map((b) => {
  const w = DEFAULT_TUNING.structureWeapons[b.id];
  if (!w) return FALLBACK;
  return make(w.damageType === "acid" ? GLOB : BULLET, w.damageType, w.attackTicks);
});

export function projectileFor(type: number, def: number): Projectile {
  if (type === EntityType.Unit || type === EntityType.Dozer) return BY_UNIT[def] ?? FALLBACK;
  return BY_BUILDING[def] ?? FALLBACK;
}
