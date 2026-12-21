/**
 * Deterministic in-sim hold-and-defend AI for disconnected/taken-over player slots (ADR-0010 §4).
 *
 * Driven purely by `sim.players.aiControlled[p] === 1`, toggled by relay-authored
 * `CommandKind.PlayerControl` commands inside lockstep TURNs so live play, reconnects,
 * and replays all agree bit-for-bit.
 */
import { CommandKind } from "@faultline/protocol";
import { FLAG_ATTACK_MOVE, SLOTS_PER_HUB, SOCKETS_PER_HUB } from "./constants.ts";
import { EntityType, NO_ENTITY, Order } from "./entities.ts";
import { UnitFlag } from "./game-content.ts";
import type { Sim } from "./sim.ts";

const AI_INTERVAL_TICKS = 10;
const THREAT_RADIUS_SQ = (48 * 65536) ** 2;
const RALLY_DIST_SQ = (24 * 65536) ** 2;
const RALLY_OFFSET_Q16 = 10 * 65536;

export function takeoverAiSystem(sim: Sim): void {
  const n = sim.config.players;
  const P = sim.players;
  const e = sim.world.entities;
  const c = sim.content;
  const barracksIdx = c.buildingIndex.get("barracks") ?? -1;
  const turretIdx = c.buildingIndex.get("turret_ground") ?? -1;

  for (let p = 0; p < n; p++) {
    if (P.aiControlled[p] === 0 || P.eliminated[p] !== 0) continue;
    if (sim.tick % AI_INTERVAL_TICKS !== p % AI_INTERVAL_TICKS) continue;

    // 1. Find player's first alive completed hub (ascending id).
    let myHub = NO_ENTITY;
    let hasBarracks = false;
    let hasTurret = false;
    const hw = e.highWater;
    for (let id = 0; id < hw; id++) {
      if (!e.alive[id] || e.owner[id] !== p) continue;
      if (e.type[id] === EntityType.Hub && e.buildLeft[id] === 0 && myHub === NO_ENTITY) {
        myHub = id;
      } else if (e.type[id] === EntityType.Building) {
        const b = e.def[id];
        if (b === barracksIdx) hasBarracks = true;
        if (b === turretIdx) hasTurret = true;
      }
    }
    if (myHub === NO_ENTITY) continue;

    // 2. Ensure a Barracks (socket 0..4) then a ground turret (slot 5..8) when affordable.
    if (sim.world.supply[p] >= 150 * 65536 && !hasBarracks && barracksIdx >= 0) {
      for (let s = 0; s < SOCKETS_PER_HUB; s++) {
        if (sim.sockets[myHub * SLOTS_PER_HUB + s] === NO_ENTITY) {
          sim.applyCommand({ kind: CommandKind.Build, player: p, hub: myHub, socket: s, buildingType: barracksIdx });
          break;
        }
      }
    } else if (!hasTurret && turretIdx >= 0 && sim.world.supply[p] >= c.bCost[turretIdx] * 65536) {
      for (let s = SOCKETS_PER_HUB; s < SLOTS_PER_HUB; s++) {
        if (sim.sockets[myHub * SLOTS_PER_HUB + s] === NO_ENTITY) {
          sim.applyCommand({ kind: CommandKind.Build, player: p, hub: myHub, socket: s, buildingType: turretIdx });
          break;
        }
      }
    }

    // 3. Train starter infantry at idle completed Barracks/Foundry.
    const infantryIdx = c.unitForRole(P.faction[p], "starterInfantry");
    if (infantryIdx >= 0) {
      for (let id = 0; id < hw; id++) {
        if (!e.alive[id] || e.owner[id] !== p || e.type[id] !== EntityType.Building) continue;
        if (e.buildLeft[id] > 0 || e.prodLen[id] > 0) continue;
        if (!c.produces(e.def[id], infantryIdx)) continue;
        if (P.popUsed[p] + c.uPop[infantryIdx] > sim.popCapOf(p)) break;
        if (sim.world.supply[p] < c.uCost[infantryIdx] * 65536) break;
        sim.applyCommand({ kind: CommandKind.Train, player: p, building: id, unitType: infantryIdx, count: 1 });
      }
    }

    // 4. Find nearest enemy entity within 48 m of hub (ascending id tie-break).
    const hx = e.posX[myHub];
    const hy = e.posY[myHub];
    const myTeam = P.team[p];
    let threat = NO_ENTITY;
    let bestD2 = THREAT_RADIUS_SQ + 1;
    for (let id = 0; id < hw; id++) {
      if (!e.alive[id] || e.team[id] === myTeam || !sim.canSeeEntity(myTeam, id)) continue;
      const dx = e.posX[id] - hx;
      const dy = e.posY[id] - hy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        threat = id;
      }
    }

    // 5. Compute rally spot 10 m from hub toward map center.
    const midX = sim.world.width * 65536;
    const midY = sim.world.height * 65536;
    const ddx = midX - hx;
    const ddy = midY - hy;
    const rx = Math.abs(ddx) >= Math.abs(ddy) ? hx + (ddx >= 0 ? RALLY_OFFSET_Q16 : -RALLY_OFFSET_Q16) : hx;
    const ry = Math.abs(ddx) >= Math.abs(ddy) ? hy : hy + (ddy >= 0 ? RALLY_OFFSET_Q16 : -RALLY_OFFSET_Q16);

    const attackUnits: number[] = [];
    const rallyUnits: number[] = [];
    for (let id = 0; id < hw; id++) {
      if (!e.alive[id] || e.owner[id] !== p || !e.isUnit(id)) continue;
      if (e.order[id] !== Order.Idle) continue;
      const def = e.def[id];
      if (c.uDamage[def] <= 0 || (c.uFlags[def] & UnitFlag.CanTerraform) !== 0) continue;
      if (threat !== NO_ENTITY) {
        attackUnits.push(id);
      } else {
        const dx = e.posX[id] - hx;
        const dy = e.posY[id] - hy;
        if (dx * dx + dy * dy > RALLY_DIST_SQ) {
          rallyUnits.push(id);
        }
      }
    }

    if (attackUnits.length > 0 && threat !== NO_ENTITY) {
      sim.applyCommand({
        kind: CommandKind.Move,
        player: p,
        flags: FLAG_ATTACK_MOVE,
        units: attackUnits,
        x: e.posX[threat],
        y: e.posY[threat],
      });
    } else if (rallyUnits.length > 0) {
      sim.applyCommand({
        kind: CommandKind.Move,
        player: p,
        flags: FLAG_ATTACK_MOVE,
        units: rallyUnits,
        x: rx,
        y: ry,
      });
    }
  }
}
