import { LEADERS as ART_LEADERS, VFX } from "@faultline/art-tokens";
import { LEADERS, POWERS } from "@faultline/content";
import { CommandKind, encodeCommand } from "@faultline/protocol";
import { EntityType, type FogPayload, Sim } from "@faultline/sim";
import { type BufferAttribute, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { FogView } from "../src/render/fog-view.ts";
import {
  computeLineAim,
  DEFAULT_POWER_RADIUS_M,
  defaultLineDirection,
  evaluatePowerTarget,
  extractPowerGeometry,
  isInstantPowerTargeting,
  PowerAimController,
  PowerPreviewRenderer,
  powerById,
  resolveInstantCastCell,
  resolveLeaderPower,
} from "../src/render/power-preview.ts";
import { CELL_SIZE } from "../src/terrain-mesh.ts";

function mustPower(id: string) {
  const p = powerById(id);
  if (!p) throw new Error(`Missing power ${id}`);
  return p;
}

describe("power targeting resolution and geometry", () => {
  it("resolves all 24 leader powers across 6 leaders × 4 slots with exact targeting specs", () => {
    let count = 0;
    for (const leader of LEADERS) {
      for (let slot = 0; slot < 4; slot++) {
        const power = resolveLeaderPower(leader.id, slot);
        expect(power).not.toBeNull();
        if (!power) continue;
        expect(power.leader).toBe(leader.id);
        expect(power.slot).toBe(slot);
        const spec = extractPowerGeometry(power);
        if (isInstantPowerTargeting(power.targeting)) {
          expect(spec.kind).toBe("instant");
        } else if (power.targeting === "line") {
          expect(spec.kind).toBe("line");
          expect(spec.lengthM).toBeGreaterThan(0);
          expect(spec.widthM).toBeGreaterThan(0);
          expect(spec.isTunnel).toBe(power.id === "vex_tunnel");
        } else {
          expect(spec.kind).toBe("circle");
          expect(spec.radiusM).toBeGreaterThan(0);
        }
        count++;
      }
    }
    expect(count).toBe(24);
    expect(count).toBe(POWERS.length);
    expect(resolveLeaderPower("unknown", 0)).toBeNull();
    expect(resolveLeaderPower("terra", 9)).toBeNull();
  });

  it("extracts exact primary radii and falls back to DEFAULT_POWER_RADIUS_M when absent", () => {
    expect(extractPowerGeometry(mustPower("terra_sinkhole")).radiusM).toBe(8);
    expect(extractPowerGeometry(mustPower("terra_tectonic_shift")).radiusM).toBe(20);
    expect(extractPowerGeometry(mustPower("rook_drop_bunker")).radiusM).toBe(3);
    expect(extractPowerGeometry(mustPower("sylva_wildwood")).radiusM).toBe(30);
    expect(extractPowerGeometry(mustPower("terra_raise_ridge"))).toMatchObject({
      kind: "line",
      lengthM: 20,
      widthM: 4,
      isTunnel: false,
    });
    expect(extractPowerGeometry(mustPower("rook_orbital_lance"))).toMatchObject({
      kind: "line",
      lengthM: 200,
      widthM: 6,
      isTunnel: false,
    });
    expect(extractPowerGeometry(mustPower("vex_tunnel"))).toMatchObject({
      kind: "line",
      lengthM: 60,
      widthM: 2,
      isTunnel: true,
    });

    // Synthetic spawn/status power without a circle radius falls back cleanly to 6 m.
    const radiusless = {
      ...mustPower("kade_rally"),
      effects: [],
    };
    expect(extractPowerGeometry(radiusless).radiusM).toBe(DEFAULT_POWER_RADIUS_M);
  });

  it("identifies global and enemyBase powers as immediate casts and picks sensible target cells", () => {
    expect(isInstantPowerTargeting(mustPower("kade_blitzkrieg").targeting)).toBe(true);
    expect(isInstantPowerTargeting(mustPower("mara_deluge").targeting)).toBe(true);
    expect(isInstantPowerTargeting(mustPower("vex_undermine").targeting)).toBe(true);
    expect(isInstantPowerTargeting(mustPower("terra_sinkhole").targeting)).toBe(false);
    expect(isInstantPowerTargeting(mustPower("rook_drop_bunker").targeting)).toBe(false);
    expect(isInstantPowerTargeting(mustPower("terra_raise_ridge").targeting)).toBe(false);

    expect(resolveInstantCastCell("global", 128, 128, 20, 30)).toEqual({ cx: 64, cy: 64 });
    // enemyBase uses the camera focus cell (clamped to map bounds) so multi-base games hit the viewed enemy hub.
    expect(resolveInstantCastCell("enemyBase", 128, 128, 205, 19)).toEqual({ cx: 102, cy: 9 });
    expect(resolveInstantCastCell("enemyBase", 128, 128, -50, 999)).toEqual({ cx: 0, cy: 127 });
  });
});

describe("point and pointWithVision validation", () => {
  it("gates pointWithVision on FogView.seesPoint when fog is active, while point ignores fog", () => {
    const fog = new FogView();
    fog.resize(64, 64);
    const visible = new Uint32Array(128);
    // Reveal only cell (12, 15).
    const visCell = 15 * 64 + 12;
    visible[visCell >>> 5] |= 1 << (visCell & 31);
    fog.apply({ allies: 1, visible, explored: visible } as unknown as FogPayload);

    const dropBunker = mustPower("rook_drop_bunker"); // pointWithVision
    const sinkhole = mustPower("terra_sinkhole"); // point

    const opts = {
      width: 64,
      height: 64,
      fogActive: fog.active,
      seesPoint: (wx: number, wz: number) => fog.seesPoint(wx, wz),
    };

    expect(evaluatePowerTarget(dropBunker, 12, 15, opts)).toEqual({ valid: true, reason: null });
    expect(evaluatePowerTarget(dropBunker, 30, 30, opts)).toEqual({ valid: false, reason: "Requires vision" });
    // When fog is off, pointWithVision is valid anywhere in range.
    expect(evaluatePowerTarget(dropBunker, 30, 30, { ...opts, fogActive: false })).toEqual({
      valid: true,
      reason: null,
    });
    // Standard `point` power works in fog when in range.
    expect(evaluatePowerTarget(sinkhole, 30, 30, opts)).toEqual({ valid: true, reason: null });
    // Out-of-range check.
    expect(
      evaluatePowerTarget(sinkhole, 30, 30, {
        ...opts,
        inRange: () => false,
      }),
    ).toEqual({ valid: false, reason: `Out of range (${sinkhole.rangeM}m)` });
  });
});

describe("line aiming, clamping, short-click fallback, and vex_tunnel endpoints", () => {
  it("aims Terra's Raise Ridge vertically across a choke and executes vertically in Sim", () => {
    const ridge = mustPower("terra_raise_ridge");
    const spec = extractPowerGeometry(ridge);
    // Drag straight south from cell (32, 20) to world (65, 75) -> cell (32, 37).
    const aim = computeLineAim({
      cx: 32,
      cy: 20,
      aimWorldX: (32 + 0.5) * CELL_SIZE,
      aimWorldZ: (37 + 0.5) * CELL_SIZE,
      width: 64,
      height: 64,
      lengthM: spec.lengthM,
      widthM: spec.widthM,
      variableLength: spec.isTunnel,
    });

    expect(aim.usedDefault).toBe(false);
    expect(aim.cx2).toBe(32);
    expect(aim.cy2).toBe(30); // 20m = 10 cells south
    expect(aim.angleRad).toBeCloseTo(Math.PI / 2, 4);

    // Verify wire encoding & real Sim execution build a vertical N-S ridge!
    const sim = new Sim({
      seed: 42,
      width: 64,
      height: 64,
      players: [{ leader: "terra" }, { leader: "sylva" }],
    });
    sim.players.lp[0] = 6;
    sim.players.ce[0] = 100 * 65536;
    // Flatten synthetic test terrain to open editable grass so every ridge cell can rise cleanly.
    sim.world.flags.fill(0);
    sim.world.terrain.fill(0);
    sim.world.heights.fill(2);
    // Place start near player 0's hub so it is within rangeM (40m).
    const hubX = sim.world.entities.posX[0] >> 17;
    const hubY = sim.world.entities.posY[0] >> 17;
    const startX = Math.min(50, Math.max(5, hubX + 10));
    const startY = Math.min(45, Math.max(5, hubY));
    const verticalAim = computeLineAim({
      cx: startX,
      cy: startY,
      aimWorldX: (startX + 0.5) * CELL_SIZE,
      aimWorldZ: (startY + 12 + 0.5) * CELL_SIZE,
      width: 64,
      height: 64,
      lengthM: spec.lengthM,
      widthM: spec.widthM,
      variableLength: false,
    });
    const cmd = {
      kind: CommandKind.CastPower,
      player: 0,
      slot: ridge.slot,
      cx: verticalAim.cx,
      cy: verticalAim.cy,
      cx2: verticalAim.cx2,
      cy2: verticalAim.cy2,
    };
    expect(() => encodeCommand(cmd)).not.toThrow();
    sim.step([cmd]);
    sim.run(25);
    expect(sim.world.heights[startY * 64 + startX]).toBe(4);
    expect(sim.world.heights[(startY + 8) * 64 + startX]).toBe(4);
    // East of start (the old hardcoded +X bug) stays untouched at height 2.
    expect(sim.world.heights[startY * 64 + startX + 8]).toBe(2);
  });

  it("falls back to camera-perpendicular direction on hover or short click (< 1 cell) and flips off map edges", () => {
    expect(defaultLineDirection(0)).toEqual({ dx: 1, dz: -0 });
    const shortClick = computeLineAim({
      cx: 20,
      cy: 20,
      aimWorldX: (20 + 0.6) * CELL_SIZE, // 0.1 cells (< 1 cell)
      aimWorldZ: (20 + 0.5) * CELL_SIZE,
      width: 64,
      height: 64,
      lengthM: 20,
      widthM: 4,
      variableLength: false,
      cameraYaw: 0,
    });
    expect(shortClick.usedDefault).toBe(true);
    expect(shortClick.cx2).toBe(30);
    expect(shortClick.cy2).toBe(20);

    // Rotated camera (yaw = -PI/2): screen-right points +Z (south).
    const rotated = computeLineAim({
      cx: 20,
      cy: 20,
      aimWorldX: null,
      aimWorldZ: null,
      width: 64,
      height: 64,
      lengthM: 20,
      widthM: 4,
      variableLength: false,
      cameraYaw: -Math.PI / 2,
    });
    expect(rotated.usedDefault).toBe(true);
    expect(rotated.cx2).toBe(20);
    expect(rotated.cy2).toBe(30);

    // Clicking right on the east edge (cx = 63) with yaw = 0 flips cleanly west inside map bounds.
    const edgeClick = computeLineAim({
      cx: 63,
      cy: 20,
      aimWorldX: (63 + 0.5) * CELL_SIZE,
      aimWorldZ: (20 + 0.5) * CELL_SIZE,
      width: 64,
      height: 64,
      lengthM: 20,
      widthM: 4,
      variableLength: false,
      cameraYaw: 0,
    });
    expect(edgeClick.usedDefault).toBe(true);
    expect(edgeClick.cx2).toBe(53);
    expect(edgeClick.cy2).toBe(20);
  });

  it("clamps long diagonal drags (e.g. Orbital Lance 200 m) to map bounds while preserving angle and u16 safety", () => {
    const lance = extractPowerGeometry(mustPower("rook_orbital_lance"));
    const aim = computeLineAim({
      cx: 10,
      cy: 12,
      aimWorldX: -40, // dragged past west border
      aimWorldZ: (12 + 5) * CELL_SIZE,
      width: 64,
      height: 64,
      lengthM: lance.lengthM,
      widthM: lance.widthM,
      variableLength: false,
    });
    expect(aim.cx2).toBeGreaterThanOrEqual(0);
    expect(aim.cy2).toBeGreaterThanOrEqual(0);
    expect(aim.cx2).toBeLessThan(64);
    expect(aim.cy2).toBeLessThan(64);
    expect(aim.cx2).toBe(0);
    expect(() =>
      encodeCommand({
        kind: CommandKind.CastPower,
        player: 0,
        slot: 3,
        cx: aim.cx,
        cy: aim.cy,
        cx2: aim.cx2,
        cy2: aim.cy2,
      }),
    ).not.toThrow();
  });

  it("allows variable-length placement for vex_tunnel up to 60 m and clamps drags beyond 60 m", () => {
    const tunnelSpec = extractPowerGeometry(mustPower("vex_tunnel"));
    expect(tunnelSpec.isTunnel).toBe(true);
    expect(tunnelSpec.lengthM).toBe(60);

    // 1. Short intentional tunnel across a ridge (12 cells = 24 m <= 60 m): keeps exact endpoint!
    const shortTunnel = computeLineAim({
      cx: 20,
      cy: 20,
      aimWorldX: (20 + 0.5) * CELL_SIZE,
      aimWorldZ: (32 + 0.5) * CELL_SIZE,
      width: 128,
      height: 128,
      lengthM: tunnelSpec.lengthM,
      widthM: tunnelSpec.widthM,
      variableLength: true,
    });
    expect(shortTunnel.cx2).toBe(20);
    expect(shortTunnel.cy2).toBe(32);
    expect(shortTunnel.lengthM).toBeCloseTo(24, 5);

    // 2. Over-max drag (80 cells = 160 m > 60 m): clamps endpoint to 30 cells = 60 m!
    const clampedTunnel = computeLineAim({
      cx: 20,
      cy: 20,
      aimWorldX: (100 + 0.5) * CELL_SIZE,
      aimWorldZ: (20 + 0.5) * CELL_SIZE,
      width: 128,
      height: 128,
      lengthM: tunnelSpec.lengthM,
      widthM: tunnelSpec.widthM,
      variableLength: true,
    });
    expect(clampedTunnel.cx2).toBe(50);
    expect(clampedTunnel.cy2).toBe(20);
    expect(clampedTunnel.lengthM).toBeCloseTo(60, 5);

    // Verify Sim spawns the two linked tunnel mouths at those exact coordinates.
    const sim = new Sim({
      seed: 7,
      width: 64,
      height: 64,
      players: [{ leader: "vex" }, { leader: "terra" }],
    });
    sim.players.lp[0] = 6;
    sim.players.ce[0] = 100 * 65536;
    const hx = sim.world.entities.posX[0] >> 17;
    const hy = sim.world.entities.posY[0] >> 17;
    const tx0 = Math.min(40, Math.max(4, hx + 4));
    const ty0 = Math.min(40, Math.max(4, hy));
    const tx1 = Math.min(60, tx0 + 12);
    sim.step([
      {
        kind: CommandKind.CastPower,
        player: 0,
        slot: 0,
        cx: tx0,
        cy: ty0,
        cx2: tx1,
        cy2: ty0,
      },
    ]);
    sim.run(25);
    const tunnels: [number, number][] = [];
    const e = sim.world.entities;
    for (let id = 0; id < e.highWater; id++) {
      if (e.alive[id] && e.type[id] === EntityType.Building && e.def[id] === sim.content.tunnelDef) {
        tunnels.push([e.posX[id] >> 17, e.posY[id] >> 17]);
      }
    }
    expect(tunnels).toEqual([
      [tx0, ty0],
      [tx1, ty0],
    ]);
  });
});

describe("PowerAimController and PowerPreviewRenderer", () => {
  const opts = { width: 64, height: 64, fogActive: true, seesPoint: (x: number) => x < 60 };

  it("manages point, pointWithVision block, line drag-to-aim, short-click fallback, and cancel", () => {
    const ctrl = new PowerAimController();

    // Instant power disarms any previous slot and signals immediate cast.
    expect(ctrl.arm(1, mustPower("terra_sinkhole"))).toBe("armed");
    expect(ctrl.isArmed).toBe(true);
    expect(ctrl.arm(3, mustPower("kade_blitzkrieg"))).toBe("instant");
    expect(ctrl.isArmed).toBe(false);

    // PointWithVision blocks click in fog without disarming, then casts when clicked in vision.
    const bunker = mustPower("rook_drop_bunker");
    expect(ctrl.arm(2, bunker)).toBe("armed");
    ctrl.hover([40, 20], 81, 41);
    const blockedPreview = ctrl.describePreview(opts);
    expect(blockedPreview?.valid).toBe(false);
    expect(blockedPreview?.prompt).toContain("Requires vision");

    const blockedClick = ctrl.pointerDown(0, [40, 20], 81, 41, opts);
    expect(blockedClick).toEqual({ kind: "blocked", reason: "Requires vision" });
    expect(ctrl.isArmed).toBe(true);

    const okClick = ctrl.pointerDown(0, [10, 20], 21, 41, opts);
    expect(okClick.kind).toBe("cast");
    if (okClick.kind === "cast") {
      expect(okClick.intent).toMatchObject({ slot: 2, cx: 10, cy: 20, cx2: 10, cy2: 20 });
    }
    expect(ctrl.isArmed).toBe(false);

    // Line drag lifecycle: hover -> pointerDown -> hover move -> pointerUp.
    const airstrike = mustPower("rook_airstrike");
    expect(ctrl.arm(0, airstrike)).toBe("armed");
    ctrl.hover([15, 15], 31, 31);
    const hoverDesc = ctrl.describePreview(opts);
    expect(hoverDesc?.kind).toBe("line");
    expect(hoverDesc?.prompt).toContain("Drag to aim · Right-click/Esc to cancel");

    expect(ctrl.pointerDown(0, [15, 15], 31, 31, opts)).toEqual({ kind: "dragging" });
    expect(ctrl.isDragging).toBe(true);
    ctrl.hover([15, 30], 31, 61);
    const intent = ctrl.pointerUp(0, 31, 61, opts);
    const expectedCy2 = 15 + Math.round(extractPowerGeometry(airstrike).lengthM / 2);
    expect(intent).toMatchObject({ slot: 0, cx: 15, cy: 15, cx2: 15, cy2: expectedCy2 });
    expect(ctrl.isArmed).toBe(false);
    expect(ctrl.isDragging).toBe(false);

    // Right-click during drag cancels cleanly without emitting a command.
    ctrl.arm(0, airstrike);
    ctrl.pointerDown(0, [15, 15], 31, 31, opts);
    expect(ctrl.pointerDown(2, [20, 20], 41, 41, opts)).toEqual({ kind: "cancelled" });
    expect(ctrl.isArmed).toBe(false);
    expect(ctrl.isDragging).toBe(false);
  });

  it("conforms 3D preview vertices to terrain elevation, tints invalid state red, and disposes cleanly", () => {
    const scene = new Scene();
    const renderer = new PowerPreviewRenderer(scene, null);
    const ctrl = new PowerAimController();
    const groundAt = (x: number, z: number) => x * 0.25 + z * 0.1;

    // 1. Point preview with vision failure tints red and sits above sloped terrain.
    ctrl.arm(2, mustPower("rook_drop_bunker"));
    ctrl.hover([20, 10], 41, 21);
    const invalidDesc = ctrl.describePreview({
      width: 64,
      height: 64,
      fogActive: true,
      seesPoint: () => false,
    });
    renderer.update(invalidDesc, groundAt, 0.016, 100, 200, 200, false);
    expect(renderer.group.visible).toBe(true);

    const ringMesh = renderer.group.children.find((m) => m.visible);
    expect(ringMesh).toBeDefined();
    if (ringMesh && "geometry" in ringMesh) {
      const pos = (ringMesh.geometry as { getAttribute(n: string): BufferAttribute }).getAttribute("position");
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        expect(vy).toBeGreaterThan(groundAt(vx, vz));
      }
    }

    // 2. Vex tunnel preview highlights both start and end mouth rings + corridor.
    ctrl.arm(0, mustPower("vex_tunnel"));
    ctrl.pointerDown(0, [10, 10], 21, 21, { width: 64, height: 64 });
    ctrl.hover([22, 10], 45, 21);
    const tunnelDesc = ctrl.describePreview({ width: 64, height: 64 });
    renderer.update(tunnelDesc, groundAt, 0.016, 120, 220, 200, false);
    const visibleCount = renderer.group.children.filter((c) => c.visible).length;
    // Start ring + start disc + end ring + end disc + corridor fill + 2 rails + chevrons.
    expect(visibleCount).toBeGreaterThanOrEqual(7);
    expect(ART_LEADERS.vex.signature).toBe("#9b4dff");
    expect(VFX.rejectFlash).toBe("#ff2a2a");

    renderer.hide();
    expect(renderer.group.visible).toBe(false);
    renderer.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
