/**
 * Simulation constants. Changing any value here changes simulation results,
 * so it REQUIRES a SIM_VERSION bump (replays store the version they were made with).
 */

/** Bump on any determinism-affecting change (logic, constants, LUTs, iteration order). */
export const SIM_VERSION = 1;

/** Fixed simulation rate. */
export const TICK_HZ = 20;
export const TICK_MS = 1000 / TICK_HZ;

/** Size of one heightfield cell in metres. */
export const CELL_M = 2;
/** Height levels are 0..MAX_HEIGHT (8 levels). */
export const MAX_HEIGHT = 7;
/** Chunk edge length in cells (render meshes, region graph, flow-field cache). */
export const CHUNK = 16;
export const CHUNK_SHIFT = 4;
export const CHUNK_CELLS = CHUNK * CHUNK;

/** Max players in one match (anchor-zone masks are 8 bits). */
export const MAX_PLAYERS = 8;
/** Player id used for neutral edits (disasters, map scripts). */
export const NEUTRAL_PLAYER = 255;

/** No enemy terraforming within 15 m of a hub or anchor turret → ceil(15 / CELL_M) cells. */
export const ANCHOR_RADIUS_CELLS = 8;

/** Max cells one terraform transaction may touch (keeps a tick bounded). */
export const MAX_TERRAFORM_CELLS = 4096;

/** Supply cost of a 3x3 Dozer action at 1x (GDD: 30 Supply). */
export const TERRAFORM_BASE_COST = 30;

/** Entity capacity (perf target is ~400 sim entities; leave headroom). */
export const MAX_ENTITIES = 4096;

/** Default state-hash interval for desync detection. */
export const HASH_INTERVAL_TICKS = 50;
