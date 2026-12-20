/** Per-player match state as typed arrays (indexed by player slot, MAX_PLAYERS wide). Hashed. */
import { MAX_PLAYERS } from "./constants.ts";

export class PlayerTable {
  readonly team = new Uint8Array(MAX_PLAYERS);
  readonly leader = new Int16Array(MAX_PLAYERS).fill(-1);
  readonly faction = new Uint8Array(MAX_PLAYERS);
  /** Tech tier 1..3. */
  readonly tier = new Uint8Array(MAX_PLAYERS);
  /** Ticks left on the current tier upgrade (0 = none running). */
  readonly upgradeLeft = new Int32Array(MAX_PLAYERS);
  /** Completed reactors (Power). */
  readonly power = new Int32Array(MAX_PLAYERS);
  /** Population in use: alive units + queued production. */
  readonly popUsed = new Int32Array(MAX_PLAYERS);
  readonly popCap = new Int32Array(MAX_PLAYERS);
  /** Hubs alive (including under construction). 0 ⇒ eliminated. */
  readonly hubs = new Int32Array(MAX_PLAYERS);
  /** Structures alive (hubs + buildings), for the comeback LP bonus. */
  readonly structures = new Int32Array(MAX_PLAYERS);
  /** Completed buildings per player × building def would be large; shrines tracked directly. */
  readonly lpRateBonusPct = new Int32Array(MAX_PLAYERS);
  /** Command Energy, Q16.16. */
  readonly ce = new Int32Array(MAX_PLAYERS);
  /** Leader points earned (powers unlock at Power.unlockLp). */
  readonly lp = new Int32Array(MAX_PLAYERS);
  /** Time-LP accumulator in 1/100 ticks. */
  readonly lpTime = new Int32Array(MAX_PLAYERS);
  /** Supply value of kills not yet converted to LP. */
  readonly lpKill = new Int32Array(MAX_PLAYERS);
  /** Control-point LP accumulator (ticks × points). */
  readonly lpCp = new Int32Array(MAX_PLAYERS);
  /** Per player × power slot (0..3): tick the power is ready again. */
  readonly cooldownUntil = new Int32Array(MAX_PLAYERS * 4);
  readonly eliminated = new Uint8Array(MAX_PLAYERS);
  /** 0 = human-controlled, 1 = built-in takeover AI (ADR-0010 §4). */
  readonly aiControlled = new Uint8Array(MAX_PLAYERS);

  hashColumns(): ArrayBufferView[] {
    return [
      this.team,
      this.leader,
      this.faction,
      this.tier,
      this.upgradeLeft,
      this.power,
      this.popUsed,
      this.popCap,
      this.hubs,
      this.structures,
      this.lpRateBonusPct,
      this.ce,
      this.lp,
      this.lpTime,
      this.lpKill,
      this.lpCp,
      this.cooldownUntil,
      this.eliminated,
      this.aiControlled,
    ];
  }
}
