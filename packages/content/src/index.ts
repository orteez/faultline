import { BUILDINGS } from "./buildings.ts";
import { DISASTERS } from "./disasters.ts";
import { LEADERS, POWERS } from "./leaders.ts";
import { DAMAGE_MATRIX, RULES } from "./rules.ts";
import { UNITS } from "./units.ts";
import type { ContentBundle } from "./validate.ts";
import { canonicalJson, fnv1aUtf8 } from "./version.ts";

export * from "./types.ts";
export { type ContentBundle, validate } from "./validate.ts";
export { canonicalJson, fnv1aUtf8 } from "./version.ts";
export { BUILDINGS, DAMAGE_MATRIX, DISASTERS, LEADERS, POWERS, RULES, UNITS };

export const CONTENT: ContentBundle & { rules: typeof RULES; damageMatrix: typeof DAMAGE_MATRIX } = {
  leaders: LEADERS,
  powers: POWERS,
  units: UNITS,
  buildings: BUILDINGS,
  disasters: DISASTERS,
  rules: RULES,
  damageMatrix: DAMAGE_MATRIX,
};

/** u32 hash of canonical content JSON. Sent in the handshake; stored in replays. */
export const CONTENT_VERSION: number = fnv1aUtf8(canonicalJson(CONTENT));

/** Stable numeric index of a building / unit id on the wire (build / train commands). */
export const BUILDING_INDEX: ReadonlyMap<string, number> = new Map(BUILDINGS.map((b, i) => [b.id, i]));
export const UNIT_INDEX: ReadonlyMap<string, number> = new Map(UNITS.map((u, i) => [u.id, i]));
