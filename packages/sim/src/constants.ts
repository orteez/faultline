/**
 * Simulation constants. Changing any value here changes simulation results,
 * so it REQUIRES a SIM_VERSION bump (replays store the version they were made with).
 */

/** Bump on any determinism-affecting change (logic, constants, LUTs, iteration order). */
export const SIM_VERSION = 2;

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

/** Q16.16 one metre. Positions are Q16.16 metres; a cell is CELL_M = 2 m, so cell = pos >> CELL_POS_SHIFT. */
export const CELL_POS_SHIFT = 17;

/** Base sockets per hub (GDD: 5) and turret slots (GDD: 4). Build.socket 0..4 = sockets, 5..8 = turret slots. */
export const SOCKETS_PER_HUB = 5;
export const TURRET_SLOTS_PER_HUB = 4;
export const SLOTS_PER_HUB = SOCKETS_PER_HUB + TURRET_SLOTS_PER_HUB;
/** Build.socket value that means "upgrade this player's tech tier at this hub". */
export const SOCKET_UPGRADE = 255;

/** Move.flags bit: attack-move (engage enemies met on the way). FLAG_QUEUE (1) is reserved by the protocol. */
export const FLAG_ATTACK_MOVE = 2;

/** Spatial hash bucket edge: 16 m (Q16.16 shift 20). */
export const GRID_SHIFT = 20;

/** Max simultaneously pending (telegraphed / delayed) power effects. */
export const MAX_PENDING_EFFECTS = 256;

/** Production queue length per building. */
export const PROD_QUEUE_MAX = 5;

/** Status effect slots per entity (see StatusSlot in entities.ts). */
export const STATUS_SLOTS = 7;

/** Supply is clamped here (Q16.16) so it never overflows int32. */
export const SUPPLY_CAP = 30000 * 65536;
