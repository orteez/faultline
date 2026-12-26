/**
 * Simulation constants. Changing any value here changes simulation results,
 * so it REQUIRES a SIM_VERSION bump (replays store the version they were made with).
 */

/** Bump on any determinism-affecting change (logic, constants, LUTs, iteration order). */
export const SIM_VERSION = 11;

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
/** Terraform command `delta` that builds a ramp (`CellFlag.Ramp`) instead of raising/lowering. */
export const TERRAFORM_RAMP_DELTA = 0;
/** Damage interrupt duration for Dozer terraform jobs: 2 s at 20 Hz (review R50). */
export const DOZER_INTERRUPT_TICKS = 40;

/** Unit collision / separation radius: 0.75 m in Q16.16 (diameter 1.5 m, FL-015). */
export const UNIT_RADIUS_Q16 = 49152;
/** Separation spatial hash bucket edge: 4 m (Q16.16 shift 18). */
export const SEP_GRID_SHIFT = 18;

/** Entity capacity (perf target is ~400 sim entities; leave headroom). */
export const MAX_ENTITIES = 4096;

/** Default state-hash interval for desync detection. */
export const HASH_INTERVAL_TICKS = 50;

// ------------------------------------------------------------------ projectiles (SIM_VERSION 10)

/** Shots in flight at once. 400 units with a few ticks of flight each stay far below this. */
export const MAX_PROJECTILES = 2048;
/** How far a structure reaches from its centre, for splash: 3 m in Q16.16. */
export const STRUCTURE_RADIUS_Q16 = 3 * 65536;
/** Damage at the edge of a burst, in percent of a direct hit. */
export const SPLASH_EDGE_PCT = 50;

/** Full state snapshot interval in worker host (30 s at 20 Hz, ADR-0014 §2). */
export const SNAPSHOT_STATE_INTERVAL_TICKS = 600;

/** Dynamic disaster frequency modes. */
export const DisasterMode = {
  Off: 0,
  Light: 1,
  Chaos: 2,
} as const;
export type DisasterMode = (typeof DisasterMode)[keyof typeof DisasterMode];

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

/** An effect with `overTicks` applies one slice every this many ticks (5 edits a second keep path rebuilds cheap). */
export const SWEEP_STEP_TICKS = 4;

/** Production queue length per building. */
export const PROD_QUEUE_MAX = 5;

/** Status effect slots per entity (see StatusSlot in entities.ts). */
export const STATUS_SLOTS = 11;

// ------------------------------------------------------------------ faction unit traits (SIM_VERSION 11)

/** Consecutive stationary ticks (`moving === 0`) required for Vanguard `entrench` units to dig in (2 s). */
export const ENTRENCH_TICKS = 40;
/** Incoming weapon damage reduction while entrenched, in %. */
export const ENTRENCH_DAMAGE_REDUCTION_PCT = 25;
/** Weapon range bonus while entrenched, in Q16.16 metres (+2 m). */
export const ENTRENCH_RANGE_BONUS_Q16 = 2 * 65536;

/** Vanguard Dozer `fieldRepair` reach in Q16.16 metres (6 m) and integer HP restored per second (every 20 ticks). */
export const FIELD_REPAIR_RANGE_Q16 = 6 * 65536;
export const FIELD_REPAIR_HP = 25;

/** Vanguard Hammer Tank `concussive` hit slow (%) and duration (2 s at 20 Hz). */
export const CONCUSSIVE_SLOW_PCT = 25;
export const CONCUSSIVE_SLOW_TICKS = 40;

/** Verdant `bioRegen` out-of-combat delay (5 s), percent of `maxHp` restored per second, and minimum HP/s. */
export const BIO_REGEN_DELAY_TICKS = 100;
export const BIO_REGEN_PCT = 1;
export const BIO_REGEN_MIN_HP = 3;

/** Verdant `corrosive` weapon impact debuff duration (3 s) and bonus weapon damage taken (%). */
export const CORRODED_TICKS = 60;
export const CORRODED_DAMAGE_BONUS_PCT = 8;

// ------------------------------------------------------------------ fog of war (ADR-0033, SIM_VERSION 7)

/** `visible` is rebuilt for every team each time the tick is a multiple of this (200 ms). */
export const FOG_UPDATE_TICKS = 4;
/** Ground viewers see forest cells only this close (Euclidean, in cells). */
export const FOG_FOREST_SIGHT_CELLS = 2;

/** Supply is clamped here (Q16.16) so it never overflows int32. */
export const SUPPLY_CAP = 30000 * 65536;

// ------------------------------------------------------------------ pathing (ADR-0009, SIM_VERSION 3)

/** Destination record pool size (ADR-0009: 256 concurrent destinations, LRU-recycled). */
export const MAX_DESTS = 256;
/** Flow-field cache: set-associative, FLOW_CACHE_SETS × FLOW_CACHE_WAYS slots, LRU by last-used tick. */
export const FLOW_CACHE_SETS = 128;
export const FLOW_CACHE_WAYS = 8;
/**
 * Time-sliced rebuild budget, in chunk cells per tick (never wall-clock). One chunk field build
 * costs CHUNK_CELLS, so 3072 cells = 12 field builds per tick (ADR-0009 FIELD_QUOTA).
 */
export const FIELD_REBUILD_CELLS_PER_TICK = 3072;
/** Queued destination re-routes (portal-graph Dijkstra) per tick (ADR-0009 ROUTE_QUOTA). */
export const ROUTE_REBUILDS_PER_TICK = 4;
/**
 * Units with no field at all for their (destination, chunk) get one built on the same tick,
 * jumping the queue: at most one per destination per tick and URGENT_BUILDS_PER_TICK in total.
 */
export const URGENT_BUILDS_PER_TICK = 8;
