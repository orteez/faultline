/**
 * Decides what to warn the player about: their base or army taking damage, the control-point clock,
 * a power that just unlocked, and Supply piling up unspent. DOM-free; `MatchFeedback` shows the result.
 */
import { LEADERS, POWERS, type Power, RULES } from "@faultline/content";
import {
  EntityType,
  type MatchStatePayload,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
  TICK_HZ,
} from "@faultline/sim";
import { POWER_KEYS } from "../input/hud-hotkeys.ts";
import { holdSecondsLeft } from "./match-hud.ts";

export type AlertKind =
  "base" | "building" | "units" | "enemy-control" | "my-control" | "power" | "enemy-power" | "idle";
export type AlertLevel = "danger" | "good" | "info";

export interface Alert {
  kind: AlertKind;
  level: AlertLevel;
  text: string;
  /** Where it happened, world metres. Absent for alerts with no place. */
  at?: readonly [number, number];
}

/** Ticks before the same kind of alert may show again. */
const REPEAT_TICKS: Readonly<Record<AlertKind, number>> = {
  base: 10 * TICK_HZ,
  building: 12 * TICK_HZ,
  units: 12 * TICK_HZ,
  "enemy-control": 15 * TICK_HZ,
  "my-control": 30 * TICK_HZ,
  power: 0,
  "enemy-power": 0,
  idle: 45 * TICK_HZ,
};
const IDLE_SUPPLY = 500;
const IDLE_AFTER_TICKS = 40 * TICK_HZ;

const formatWait = (s: number): string => (s < 90 ? `${s}s` : `${Math.ceil(s / 60)} min`);

export interface EnemyCast {
  powerId: string;
  /** The player may know of this cast: they see the caster or the ground it lands on. */
  seen: boolean;
  /** Where it was aimed, world metres. */
  at: readonly [number, number];
}

/** A map-wide power that changes the ground is there for everyone to see, fog or not. */
function reshapesTheMap(power: Power): boolean {
  return power.targeting === "global" && power.effects.some((e) => e.kind === "setTerrain" || e.kind === "terraform");
}

/** Whole seconds the longest-lasting effect stays; 0 when the power is over at once or what it does is for good. */
function lastsSeconds(power: Power): number {
  const ticks = power.effects.map((e) => ("ticks" in e ? e.ticks : "lifetimeTicks" in e ? e.lifetimeTicks : 0));
  return Math.round(Math.max(0, ...ticks) / TICK_HZ);
}

/** The warning for a power an enemy cast, or null when fog keeps it from the player. */
export function enemyPowerAlert({ powerId, seen, at }: EnemyCast): Alert | null {
  const power = POWERS.find((p) => p.id === powerId);
  if (!power || !(seen || reshapesTheMap(power))) return null;
  const leader = LEADERS.find((l) => l.id === power.leader)?.name ?? "The enemy";
  const seconds = lastsSeconds(power);
  const lasts = seconds > 0 && !power.description.includes(`${seconds} s`) ? ` Lasts ${seconds} s.` : "";
  return {
    kind: "enemy-power",
    level: "danger",
    text: `Enemy ${leader} cast ${power.name}: ${power.description}${lasts}`,
    // A map-wide power has no place to jump to.
    ...(power.targeting === "global" ? {} : { at }),
  };
}

export class AlertTracker {
  private readonly localPlayer: number;
  private readonly hp = new Map<number, number>();
  private readonly lastShown = new Map<AlertKind, number>();
  private lp: number | null = null;

  constructor(localPlayer: number) {
    this.localPlayer = localPlayer;
  }

  /** New alerts since the last call. `snapshot` and `state` are the latest the sim published. */
  update(state: MatchStatePayload, snapshot: Int32Array): Alert[] {
    const tick = snapshot[0] ?? 0;
    const out: Alert[] = [];
    const raise = (alert: Alert): void => {
      const last = this.lastShown.get(alert.kind);
      if (last !== undefined && tick - last < REPEAT_TICKS[alert.kind]) return;
      this.lastShown.set(alert.kind, tick);
      out.push(alert);
    };

    for (let i = 0; i < (snapshot[1] ?? 0); i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      if (snapshot[o + SnapField.Owner] !== this.localPlayer) continue;
      const id = snapshot[o + SnapField.Id] as number;
      const hp = snapshot[o + SnapField.Hp] as number;
      const before = this.hp.get(id);
      this.hp.set(id, hp);
      if (before === undefined || hp >= before) continue;
      const at = [
        (snapshot[o + SnapField.X] as number) / 65536,
        (snapshot[o + SnapField.Y] as number) / 65536,
      ] as const;
      const type = snapshot[o + SnapField.Type];
      if (type === EntityType.Hub) raise({ kind: "base", level: "danger", text: "Your base is under attack!", at });
      else if (type === EntityType.Building)
        raise({ kind: "building", level: "danger", text: "A building is under attack!", at });
      else raise({ kind: "units", level: "danger", text: "Your units are under attack!", at });
    }

    const me = state.players.find((p) => p.slot === this.localPlayer);
    if (!me || state.outcome) return out;

    for (let team = 0; team < state.holdSince.length; team++) {
      const since = state.holdSince[team] ?? -1;
      if (since < 0) continue;
      const seconds = holdSecondsLeft(since, state.tick);
      const points = RULES.win.controlPointsToHold;
      if (team === me.team)
        raise({
          kind: "my-control",
          level: "good",
          text: `You hold ${points} points. Keep them ${formatWait(seconds)} to win!`,
        });
      else
        raise({
          kind: "enemy-control",
          level: "danger",
          text: `Enemy holds ${points} points. Take one back within ${formatWait(seconds)}!`,
        });
    }

    if (this.lp !== null && me.lp > this.lp) {
      const leader = LEADERS.find((l) => l.id === me.leader);
      const ids = leader ? [...leader.powers, leader.ultimate] : [];
      ids.forEach((id, slot) => {
        const power = POWERS.find((p) => p.id === id);
        if (power && power.unlockLp > (this.lp as number) && power.unlockLp <= me.lp)
          raise({ kind: "power", level: "good", text: `${power.name} unlocked: press ${POWER_KEYS[slot]}` });
      });
    }
    this.lp = me.lp;

    const training = state.hubs.some((h) => h.owner === me.slot && h.sockets.some((s) => s.prodQueue.length > 0));
    if (state.tick >= IDLE_AFTER_TICKS && me.supply >= IDLE_SUPPLY && !training && me.popUsed < me.popCap)
      raise({ kind: "idle", level: "info", text: "Supply is piling up: build (B) and train (G) an army." });

    return out;
  }
}
