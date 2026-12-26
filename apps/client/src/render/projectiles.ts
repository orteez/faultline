/**
 * How each weapon's shot looks. The sim flies the shot and says when it lands; this is only what is drawn on the
 * way. Data built once from content, three-free.
 */
import { BUILDINGS, type DamageType, UNITS } from "@faultline/content";
import { DEFAULT_TUNING, EntityType } from "@faultline/sim";

export interface Projectile {
  /** Arc height as a share of the distance. */
  readonly arc: number;
  /** Drawn length (m) and thickness (times the tracer's). */
  readonly length: number;
  readonly width: number;
  /** How far ahead of the attacker's middle the muzzle is (m). */
  readonly reach: number;
  readonly damage: DamageType;
  readonly heavy: boolean;
  /** Radius it bursts over (m), 0 for a single hit. */
  readonly splash: number;
  /** Its arrival kicks the camera. */
  readonly shakes: boolean;
}

type Look = Omit<Projectile, "damage" | "splash">;

const BULLET: Look = {
  arc: 0,
  length: 3.4,
  width: 1,
  reach: 0.6,
  heavy: false,
  shakes: false,
};
const SHELL: Look = {
  arc: 0.02,
  length: 2,
  width: 2.4,
  reach: 1.8,
  heavy: true,
  shakes: false,
};
const ROCKET: Look = {
  arc: 0.07,
  length: 1.5,
  width: 1.8,
  reach: 0.6,
  heavy: false,
  shakes: false,
};
const LOB: Look = {
  arc: 0.3,
  length: 1.1,
  width: 3.6,
  reach: 1.2,
  heavy: true,
  shakes: true,
};
const BEAM: Look = {
  arc: 0,
  length: 60,
  width: 1.1,
  reach: 1,
  heavy: false,
  shakes: false,
};
const GLOB: Look = {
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

function make(look: Look, damage: DamageType, splash = 0): Projectile {
  return { ...look, damage, splash };
}

const FALLBACK = make(BULLET, "ballistic");

const BY_UNIT = UNITS.map((u) => make(unitLook(u.role, u.damageType), u.damageType, u.splashRadiusM));

const BY_BUILDING = BUILDINGS.map((b) => {
  const w = DEFAULT_TUNING.structureWeapons[b.id];
  if (!w) return FALLBACK;
  return make(w.damageType === "acid" ? GLOB : BULLET, w.damageType);
});

export function projectileFor(type: number, def: number): Projectile {
  if (type === EntityType.Unit || type === EntityType.Dozer) return BY_UNIT[def] ?? FALLBACK;
  return BY_BUILDING[def] ?? FALLBACK;
}
