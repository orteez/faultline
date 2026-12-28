/**
 * Playable RTS HUD, Command Card, Match Setup modal, and Victory/Defeat banner.
 * Pure query/formatting helpers are exported separately so unit tests stay DOM-free.
 */
import { TEAM_COLORS, type TeamPaletteId, UI } from "@faultline/art-tokens";
import {
  BUILDING_INDEX,
  BUILDINGS,
  type BuildingDef,
  LEADERS,
  POWERS,
  type Power,
  RULES,
  UNIT_INDEX,
  UNITS,
  type UnitDef,
  type UnitTrait,
} from "@faultline/content";
import { type Command, CommandKind } from "@faultline/protocol";
import {
  BIO_REGEN_DELAY_TICKS,
  BIO_REGEN_PCT,
  CONCUSSIVE_SLOW_PCT,
  CONCUSSIVE_SLOW_TICKS,
  CORRODED_DAMAGE_BONUS_PCT,
  CORRODED_TICKS,
  DEFAULT_TUNING,
  ENTRENCH_DAMAGE_REDUCTION_PCT,
  ENTRENCH_RANGE_BONUS_Q16,
  ENTRENCH_TICKS,
  FIELD_REPAIR_HP,
  type MatchStateHub,
  type MatchStatePayload,
  type MatchStatePlayer,
  NO_ENTITY,
  SLOTS_PER_HUB,
  SOCKET_UPGRADE,
  SOCKETS_PER_HUB,
  TICK_HZ,
} from "@faultline/sim";
import { type HudKey, type HudMenu, hudKey, POWER_KEYS } from "../input/hud-hotkeys.ts";
import type { MatchStats } from "./match-stats.ts";

export type PowerDef = Power;
export type TerraformMode = "off" | "raise" | "lower" | "ramp";
export type MatchMode = "1v1" | "coop" | "2v2";
export type VsAiSpeed = 0.5 | 1 | 2;

export interface PowerAvailability {
  unlocked: boolean;
  ready: boolean;
  afford: boolean;
  cooldownSec: number;
}

export interface ControlSummary {
  mine: number;
  enemy: number;
  neutral: number;
  holdSec: number | null;
  holdingTeam: number | null;
}

export interface MatchHudOptions {
  localPlayer: number;
  mapId: string;
  leaderId: string;
  aiBot: string;
  mode?: MatchMode;
  isSpectator?: boolean;
  onCommand: (cmd: Command) => void;
  onArmPower: (slot: number, targeting: PowerDef["targeting"]) => void;
  onSetTerraform: (mode: TerraformMode) => void;
  getTerraformMode: () => TerraformMode;
  onNewMatch: (opts: {
    map: string;
    leader: string;
    ai: string;
    mode: MatchMode;
    disasters: "off" | "light" | "chaos";
    fog: boolean;
  }) => void;
  onSetGameSpeed?: (speed: VsAiSpeed) => void;
  onTogglePause?: (paused: boolean) => void;
  /** The Match Setup dialog opened or closed. */
  onSetupToggle?: (open: boolean) => void;
  initialShowSetup?: boolean;
  initialTeamPalette?: TeamPaletteId;
  initialDisasters?: "off" | "light" | "chaos";
  initialFog?: boolean;
  onOpenSettings?: () => void;
  onOpenMultiplayer?: () => void;
  onExportReplay?: () => void;
  onLoadReplayFile?: (file: File) => void;
  /** True for a key the player has bound to something else: the command card leaves it alone. */
  isKeyBound?: (code: string) => boolean;
  /** True while a dialog is up: no card hotkeys then. */
  hotkeysBlocked?: () => boolean;
  getMatchStats?: () => MatchStats;
  onOutcome?: () => void;
}

const NEUTRAL_TEAM = 255;
const RENDER_THROTTLE_MS = 100;
const ORDER_SETTLE_TICKS = 12;

const BUILD_CARD_IDS = [
  "extractor",
  "reactor",
  "barracks",
  "foundry",
  "airpad",
  "leader_shrine",
  "turret_ground",
  "turret_air",
] as const;

const PRODUCER_GROUPS = [
  { id: "barracks", label: "Barracks" },
  { id: "foundry", label: "Foundry" },
  { id: "airpad", label: "Airpad" },
] as const;

const MAP_OPTIONS = [
  { id: "sunlit-canyon", label: "Sunlit Canyon" },
  { id: "crystal-marsh", label: "Crystal Marsh" },
  { id: "snow-ridge", label: "Snow Ridge" },
  { id: "overgrown-city", label: "Overgrown City" },
  { id: "procedural", label: "Procedural" },
] as const;

const MODE_OPTIONS: readonly { id: MatchMode; label: string }[] = [
  { id: "1v1", label: "1v1 Skirmish" },
  { id: "coop", label: "2v2 Co-op vs AI" },
  { id: "2v2", label: "2v2 Skirmish" },
];

const AI_OPTIONS = [
  { id: "easy", label: "Easy AI" },
  { id: "normal", label: "Normal AI" },
  { id: "hard", label: "Hard AI" },
  { id: "brutal", label: "Brutal AI" },
  { id: "terraformer", label: "Terraformer AI" },
  { id: "rush", label: "Rush AI" },
  { id: "boom", label: "Boom AI" },
  { id: "turtle", label: "Turtle AI" },
  { id: "none", label: "None (Sandbox)" },
] as const;

const VS_AI_SPEED_OPTIONS: readonly VsAiSpeed[] = [0.5, 1, 2];
const TWO_PLAYER_MAPS = new Set(["sunlit-canyon", "crystal-marsh"]);

const TERRAFORM_BUTTONS: readonly { mode: TerraformMode; label: string; key: string }[] = [
  { mode: "raise", label: "Raise", key: "R" },
  { mode: "lower", label: "Lower", key: "L" },
  { mode: "ramp", label: "Ramp", key: "T" },
  { mode: "off", label: "Off", key: "Esc" },
];

const SHORT_BUILDING_NAMES: Readonly<Record<string, string>> = {
  extractor: "Ext",
  reactor: "Rct",
  barracks: "Brk",
  foundry: "Fnd",
  airpad: "Air",
  leader_shrine: "Shr",
  turret_ground: "T·G",
  turret_air: "T·A",
  turret_anchor: "T·N",
};

const BUILDING_BY_ID: ReadonlyMap<string, BuildingDef> = new Map(BUILDINGS.map((b) => [b.id, b]));
const POWER_BY_ID: ReadonlyMap<string, PowerDef> = new Map(POWERS.map((p) => [p.id, p]));
const LEADER_BY_ID = new Map(LEADERS.map((l) => [l.id, l]));

const UNITS_BY_FACTION_PRODUCER: Readonly<
  Record<"vanguard" | "verdant", Readonly<Record<string, readonly UnitDef[]>>>
> = {
  vanguard: groupUnitsForFaction("vanguard"),
  verdant: groupUnitsForFaction("verdant"),
};

function groupUnitsForFaction(faction: "vanguard" | "verdant"): Record<string, UnitDef[]> {
  const out: Record<string, UnitDef[]> = { barracks: [], foundry: [], airpad: [] };
  for (const unit of UNITS) {
    if (unit.faction !== faction) continue;
    const list = out[unit.producedAt];
    if (list) list.push(unit);
  }
  return out;
}

// ------------------------------------------------------------------ pure helpers

/** Returns the player's primary hub (preferring a completed hub), or `null` if none remain. */
export function findPlayerHub(state: MatchStatePayload, player: number): MatchStateHub | null {
  let fallback: MatchStateHub | null = null;
  for (const hub of state.hubs) {
    if (hub.owner !== player) continue;
    if (hub.buildLeft <= 0) return hub;
    if (fallback === null) fallback = hub;
  }
  return fallback;
}

/** Returns the first free socket (`0..4`) or turret slot (`5..8`) on `hub`, or `-1` when full. */
export function findFreeSocket(hub: MatchStateHub, slotType: "socket" | "turret"): number {
  const start = slotType === "socket" ? 0 : SOCKETS_PER_HUB;
  const end = slotType === "socket" ? SOCKETS_PER_HUB : SLOTS_PER_HUB;
  for (let slot = start; slot < end; slot++) {
    const entry = hub.sockets.find((s) => s.slot === slot);
    if (entry && entry.entityId === NO_ENTITY && entry.buildingId === null) {
      return slot;
    }
  }
  return -1;
}

/** Returns the entityId of the completed producer matching `buildingId` with the shortest queue. */
export function findBestProducer(hub: MatchStateHub, buildingId: string): number | null {
  let bestId: number | null = null;
  let bestQueue = Number.POSITIVE_INFINITY;
  let bestSlot = Number.POSITIVE_INFINITY;
  for (const sock of hub.sockets) {
    if (sock.entityId === NO_ENTITY || sock.buildingId !== buildingId || sock.buildLeft > 0) continue;
    const qLen = sock.prodQueue.length;
    if (qLen < bestQueue || (qLen === bestQueue && sock.slot < bestSlot)) {
      bestQueue = qLen;
      bestSlot = sock.slot;
      bestId = sock.entityId;
    }
  }
  return bestId;
}

/** Computes unlock, cooldown, and Command Energy affordability for one leader power slot. */
export function powerAvailability(player: MatchStatePlayer, power: PowerDef, tick: number): PowerAvailability {
  const unlocked = player.lp >= power.unlockLp;
  const cooldownUntil = player.cooldownUntil[power.slot] ?? 0;
  const remainingTicks = Math.max(0, cooldownUntil - tick);
  const ready = remainingTicks === 0;
  const cooldownSec = remainingTicks === 0 ? 0 : Math.ceil(remainingTicks / TICK_HZ);
  const afford = player.ce >= power.ceCost;
  return { unlocked, ready, afford, cooldownSec };
}

/** Why a building cannot be placed, short enough for its button, or null when it can. */
export function buildBlocker(
  def: BuildingDef,
  player: MatchStatePlayer | null,
  hub: MatchStateHub | null,
  owned: number,
): string | null {
  if (!player || !hub) return "No base";
  if (def.maxPerPlayer !== undefined && owned >= def.maxPerPlayer) return "MAX";
  if (hub.buildLeft > 0) return "Base building";
  if (findFreeSocket(hub, def.slot === "turret" ? "turret" : "socket") < 0) return "No free slot";
  if (player.supply < def.costSupply) return `Need ${def.costSupply - player.supply}S`;
  return null;
}

/** Why a unit cannot be queued, or null when it can. `hasProducer`: its building stands, finished. */
export function trainBlocker(def: UnitDef, player: MatchStatePlayer | null, hasProducer: boolean): string | null {
  if (!player) return "No base";
  if (!hasProducer) return `Need ${PRODUCER_GROUPS.find((g) => g.id === def.producedAt)?.label ?? def.producedAt}`;
  if (player.tier < def.tier) return `Need Tier ${def.tier}`;
  if (player.popUsed + def.pop > player.popCap) return "Army full";
  if (player.supply < def.costSupply) return `Need ${def.costSupply - player.supply}S`;
  return null;
}

/** Why a power cannot be cast, or null when it is ready. */
export function powerBlocker(player: MatchStatePlayer, power: PowerDef, tick: number): string | null {
  const { unlocked, ready, afford, cooldownSec } = powerAvailability(player, power, tick);
  if (!unlocked) return `At ${power.unlockLp} LP`;
  if (!ready) return `Wait ${cooldownSec}s`;
  if (!afford) return `Need ${power.ceCost - player.ce} CE`;
  return null;
}

/** Formats a 20 Hz simulation tick as `MM:SS`. */
export function formatMatchClock(tick: number): string {
  const totalSec = Math.floor(Math.max(0, tick) / TICK_HZ);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Seconds until a hold begun at `since` wins: holding cannot win before the sim's opening period is over. */
export function holdSecondsLeft(since: number, tick: number): number {
  const left = Math.max(RULES.win.holdTicks - (tick - since), RULES.sim.controlWinAfterTick - tick);
  return Math.ceil(Math.max(0, left) / TICK_HZ);
}

/** Summarizes control point ownership and active hold victory countdown. */
export function formatControlSummary(state: MatchStatePayload, myTeam: number): ControlSummary {
  let mine = 0;
  let enemy = 0;
  let neutral = 0;
  for (const cp of state.controlPoints) {
    if (cp.ownerTeam === NEUTRAL_TEAM) neutral++;
    else if (cp.ownerTeam === myTeam) mine++;
    else enemy++;
  }

  let holdingTeam: number | null = null;
  let earliestSince = Number.POSITIVE_INFINITY;
  for (let team = 0; team < state.holdSince.length; team++) {
    const since = state.holdSince[team] ?? -1;
    if (since >= 0 && since < earliestSince) {
      earliestSince = since;
      holdingTeam = team;
    }
  }

  const holdSec = holdingTeam === null ? null : holdSecondsLeft(earliestSince, state.tick);
  return { mine, enemy, neutral, holdSec, holdingTeam };
}

const TRAIT_INFO: Readonly<Partial<Record<UnitTrait, { readonly tag: string; readonly detail: string }>>> = {
  entrench: {
    tag: "Dug-In",
    detail: `Dug-In: after ${ENTRENCH_TICKS / TICK_HZ}s still, −${ENTRENCH_DAMAGE_REDUCTION_PCT}% damage taken & +${ENTRENCH_RANGE_BONUS_Q16 / 65536}m range`,
  },
  fieldRepair: {
    tag: "Field Repair",
    detail: `Field Repair: while idle, repairs nearby vehicle/structure (+${FIELD_REPAIR_HP} HP/s)`,
  },
  concussive: {
    tag: "Concussive",
    detail: `Concussive Shells: hits slow ground units by ${CONCUSSIVE_SLOW_PCT}% for ${CONCUSSIVE_SLOW_TICKS / TICK_HZ}s`,
  },
  bioRegen: {
    tag: "Bio-Regen",
    detail: `Bio-Regen: heals ${BIO_REGEN_PCT}%+ HP/s after ${BIO_REGEN_DELAY_TICKS / TICK_HZ}s out of combat`,
  },
  corrosive: {
    tag: "Corrosive",
    detail: `Corrosive Acid: hits corrode targets (+${CORRODED_DAMAGE_BONUS_PCT}% damage taken for ${CORRODED_TICKS / TICK_HZ}s)`,
  },
  flattensForest: { tag: "Crusher", detail: "Crushes forest into open ground" },
  swimsFloods: { tag: "Amphibious", detail: "Amphibious: moves at full speed in water" },
  makesCraters: { tag: "Craters", detail: "Artillery shells can crater terrain" },
  antiAirOnly: { tag: "Anti-Air", detail: "Targets aircraft only" },
  flying: { tag: "Aircraft", detail: "Flying unit" },
};

/** Human-readable badge and tooltip description for a mechanical unit trait, or `null` for baseline tags. */
export function describeUnitTrait(trait: UnitTrait): { readonly tag: string; readonly detail: string } | null {
  return TRAIT_INFO[trait] ?? null;
}

/** Short mechanical trait tags displayed on a unit's Train card button. */
export function unitTraitTags(def: UnitDef): string[] {
  const tags: string[] = [];
  for (const trait of def.traits ?? []) {
    const info = describeUnitTrait(trait);
    if (info) tags.push(info.tag);
  }
  return tags;
}

/** Rich multi-part tooltip string for a unit's Train button, surfacing stats and faction mechanics. */
export function formatUnitTooltip(def: UnitDef): string {
  const parts = [`${def.name} · T${def.tier} · ${def.costSupply} Supply · ${def.pop} Pop · HP ${def.hp}`];
  if (def.damage > 0 && def.attackTicks > 0) {
    parts[0] += ` · ${def.damage} ${def.damageType} (${def.rangeM}m)`;
  }
  if (def.canTerraform) {
    parts.push("Terraformer: raises, lowers, and builds ramps");
  }
  for (const trait of def.traits ?? []) {
    const info = describeUnitTrait(trait);
    if (info) parts.push(info.detail);
  }
  return parts.join("\n");
}

// ------------------------------------------------------------------ HUD class

interface PowerSlotRefs {
  button: HTMLButtonElement;
  title: HTMLSpanElement;
  meta: HTMLSpanElement;
  badge: HTMLSpanElement;
}

interface BuildButtonRefs {
  def: BuildingDef;
  index: number;
  button: HTMLButtonElement;
  cost: HTMLSpanElement;
}

interface TrainButtonRefs {
  def: UnitDef;
  index: number;
  button: HTMLButtonElement;
  meta: HTMLSpanElement;
  queue: HTMLSpanElement;
}

export class MatchHud {
  private readonly opts: MatchHudOptions;
  private readonly root: HTMLDivElement;

  // Top bar refs
  private readonly supplyEl: HTMLSpanElement;
  private readonly powerEl: HTMLSpanElement;
  private readonly popEl: HTMLSpanElement;
  private readonly tierEl: HTMLSpanElement;
  private readonly lpEl: HTMLSpanElement;
  private readonly ceEl: HTMLSpanElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly cpDotsEl: HTMLDivElement;
  private readonly cpHoldEl: HTMLSpanElement;

  // Command card refs
  private readonly tabBuildBtn: HTMLButtonElement;
  private readonly tabTrainBtn: HTMLButtonElement;
  private readonly buildPanel: HTMLDivElement;
  private readonly trainPanel: HTMLDivElement;
  private readonly socketChips: HTMLDivElement[] = [];
  private readonly buildButtons: BuildButtonRefs[] = [];
  private readonly upgradeBtn: HTMLButtonElement;
  private readonly trainGroupsContainer: HTMLDivElement;
  private trainButtons: TrainButtonRefs[] = [];
  private renderedFaction: "vanguard" | "verdant" | null = null;
  private readonly powerSlots: PowerSlotRefs[] = [];
  private readonly terraformButtons = new Map<TerraformMode, HTMLButtonElement>();

  // Setup modal refs
  private readonly setupOverlay: HTMLDivElement;
  private readonly modeSelect: HTMLSelectElement;
  private readonly mapSelect: HTMLSelectElement;
  private readonly leaderSelect: HTMLSelectElement;
  private readonly aiSelect: HTMLSelectElement;

  // Outcome banner refs
  private readonly outcomeOverlay: HTMLDivElement;
  private readonly outcomeTitleEl: HTMLDivElement;
  private readonly outcomeDetailEl: HTMLDivElement;

  private activePowerSlot: number | null = null;
  private teamPalette: TeamPaletteId;
  private showSetup: boolean;
  private selectedMode: MatchMode;
  private selectedMap: string;
  private selectedLeader: string;
  private selectedAi: string;
  private selectedDisasters: "off" | "light" | "chaos";
  private selectedFog: boolean;
  private gameSpeed: VsAiSpeed = 1;
  private gamePaused = false;
  private readonly speedButtons = new Map<VsAiSpeed, HTMLButtonElement>();
  private pauseBtn: HTMLButtonElement | null = null;
  private latestState: MatchStatePayload | null = null;
  private lastRenderMs = Number.NEGATIVE_INFINITY;
  private lastOutcomeKey = "";
  private menu: HudMenu = "off";
  /** Slots just ordered, by slot number, with the tick: the match state has not caught up with them yet. */
  private readonly orderedSlots = new Map<number, number>();
  private readonly statsEl: HTMLDivElement;
  private disposed = false;

  constructor(opts: MatchHudOptions) {
    this.opts = opts;
    this.teamPalette = opts.initialTeamPalette ?? "default";
    this.selectedMode = opts.mode ?? "1v1";
    this.selectedMap = opts.mapId;
    this.selectedLeader = opts.leaderId;
    this.selectedAi = opts.aiBot;
    this.selectedDisasters = opts.initialDisasters ?? "light";
    this.selectedFog = opts.initialFog === true;
    this.showSetup = opts.initialShowSetup === true;

    const root = document.createElement("div");
    root.id = "match-hud";
    Object.assign(root.style, {
      position: "fixed",
      inset: "0",
      zIndex: "18",
      pointerEvents: "none",
      fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
      color: UI.text,
      userSelect: "none",
    });
    this.root = root;

    // ---------------------------------------------------------------- Top bar
    const topBar = document.createElement("header");
    topBar.id = "hud-top-bar";
    Object.assign(topBar.style, {
      position: "fixed",
      top: "0",
      left: "0",
      right: "0",
      height: "42px",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      padding: "0 12px",
      background: `linear-gradient(180deg, ${UI.panel}f2 0%, ${UI.bg}e6 100%)`,
      borderBottom: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 2px 12px rgb(0 0 0 / 45%)",
      pointerEvents: "auto",
      boxSizing: "border-box",
    });

    const resourcesGroup = makeRow("10px");
    this.supplyEl = makeStatPill(resourcesGroup, "Supply", UI.supply, "Supply");
    this.powerEl = makeStatPill(resourcesGroup, "Power", UI.power, "Power (Reactors)");
    this.popEl = makeStatPill(resourcesGroup, "Army", UI.text, "Population used / cap");
    this.tierEl = makeStatPill(resourcesGroup, "Tier", UI.accent, "Tech Tier");
    this.lpEl = makeStatPill(
      resourcesGroup,
      "LP",
      UI.leaderPoints,
      "Leader Points: earned by fighting and building; they unlock powers",
    );
    this.ceEl = makeStatPill(
      resourcesGroup,
      "Energy",
      UI.commandEnergy,
      "Command Energy: refills over time; powers spend it",
    );
    topBar.appendChild(resourcesGroup);

    const centerGroup = makeRow("10px");
    this.clockEl = document.createElement("span");
    this.clockEl.textContent = "00:00";
    Object.assign(this.clockEl.style, {
      font: "700 13px/1 ui-monospace, SFMono-Regular, Menlo, monospace",
      color: UI.text,
      minWidth: "46px",
      textAlign: "center",
    });
    centerGroup.appendChild(this.clockEl);

    const cpWrap = makeRow("5px");
    cpWrap.title = `Hold ${RULES.win.controlPointsToHold}/${RULES.win.controlPointsTotal} control points to win`;
    this.cpDotsEl = makeRow("4px");
    this.cpHoldEl = document.createElement("span");
    Object.assign(this.cpHoldEl.style, {
      font: "600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace",
      color: UI.accent,
      minWidth: "36px",
    });
    cpWrap.append(this.cpDotsEl, this.cpHoldEl);
    centerGroup.appendChild(cpWrap);
    if (opts.onSetGameSpeed || opts.onTogglePause) {
      const speedGroup = makeRow("3px");
      if (opts.onSetGameSpeed) {
        for (const s of VS_AI_SPEED_OPTIONS) {
          const btn = makeButton(`${s}×`, {
            padding: "2px 6px",
            fontSize: "10px",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          });
          btn.dataset.gameSpeed = String(s);
          btn.addEventListener("click", () => {
            if (this.gameSpeed === s) return;
            this.gameSpeed = s;
            this.refreshSpeedControls();
            this.opts.onSetGameSpeed?.(s);
          });
          speedGroup.appendChild(btn);
          this.speedButtons.set(s, btn);
        }
      }
      if (opts.onTogglePause) {
        const pauseBtn = makeButton("Pause", {
          padding: "2px 7px",
          fontSize: "10px",
        });
        pauseBtn.id = "hud-pause-btn";
        pauseBtn.addEventListener("click", () => {
          this.gamePaused = !this.gamePaused;
          this.refreshSpeedControls();
          this.opts.onTogglePause?.(this.gamePaused);
        });
        speedGroup.appendChild(pauseBtn);
        this.pauseBtn = pauseBtn;
      }
      centerGroup.appendChild(speedGroup);
      this.refreshSpeedControls();
    }
    topBar.appendChild(centerGroup);

    const rightGroup = makeRow("6px");
    if (opts.onExportReplay) {
      const saveBtn = makeButton("Save Replay", {
        background: UI.panel,
        borderColor: UI.panelBorder,
        padding: "5px 8px",
      });
      saveBtn.id = "hud-save-replay-btn";
      saveBtn.addEventListener("click", () => opts.onExportReplay?.());
      rightGroup.appendChild(saveBtn);
    }
    if (opts.onLoadReplayFile) {
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = ".flr,.json";
      fileInput.style.display = "none";
      fileInput.addEventListener("change", () => {
        const f = fileInput.files?.[0];
        if (f) opts.onLoadReplayFile?.(f);
        fileInput.value = "";
      });
      const loadBtn = makeButton("Load Replay", {
        background: UI.panel,
        borderColor: UI.panelBorder,
        padding: "5px 8px",
      });
      loadBtn.id = "hud-load-replay-btn";
      loadBtn.addEventListener("click", () => fileInput.click());
      rightGroup.append(fileInput, loadBtn);
    }
    if (opts.onOpenMultiplayer) {
      const onlineBtn = makeButton("Online", {
        background: UI.panel,
        borderColor: UI.accent,
        color: UI.accent,
        padding: "5px 8px",
        fontWeight: "700",
      });
      onlineBtn.id = "hud-online-btn";
      onlineBtn.addEventListener("click", () => opts.onOpenMultiplayer?.());
      rightGroup.appendChild(onlineBtn);
    }
    if (opts.onOpenSettings) {
      const settingsBtn = makeButton("Settings", {
        background: UI.panel,
        borderColor: UI.panelBorder,
        padding: "5px 8px",
      });
      settingsBtn.id = "hud-settings-btn";
      settingsBtn.addEventListener("click", () => opts.onOpenSettings?.());
      rightGroup.appendChild(settingsBtn);
    }
    const newMatchBtn = makeButton("New Match", {
      background: UI.panel,
      borderColor: UI.panelBorder,
      padding: "5px 10px",
    });
    newMatchBtn.id = "hud-new-match-btn";
    newMatchBtn.addEventListener("click", () => this.toggleSetup());
    rightGroup.appendChild(newMatchBtn);
    topBar.appendChild(rightGroup);
    root.appendChild(topBar);

    // ---------------------------------------------------------------- Command Card (bottom-right)
    const card = document.createElement("section");
    card.id = "hud-command-card";
    Object.assign(card.style, {
      position: "fixed",
      right: "8px",
      bottom: "42px",
      width: "356px",
      maxWidth: "calc(100vw - 212px)",
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      padding: "8px",
      borderRadius: "10px",
      background: `${UI.bg}eb`,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 8px 24px rgb(0 0 0 / 50%)",
      pointerEvents: "auto",
      boxSizing: "border-box",
    });

    // Tab header (Build | Train)
    const tabsRow = makeRow("4px");
    this.tabBuildBtn = makeButton("Build (B)", { flex: "1", padding: "4px 8px", fontSize: "11px" });
    this.tabTrainBtn = makeButton("Train (G)", { flex: "1", padding: "4px 8px", fontSize: "11px" });
    this.tabBuildBtn.addEventListener("click", () => {
      this.setMenu("off");
      this.setTab("build");
    });
    this.tabTrainBtn.addEventListener("click", () => {
      this.setMenu("off");
      this.setTab("train");
    });
    tabsRow.append(this.tabBuildBtn, this.tabTrainBtn);
    card.appendChild(tabsRow);

    // Build panel
    this.buildPanel = document.createElement("div");
    Object.assign(this.buildPanel.style, { display: "flex", flexDirection: "column", gap: "5px" });

    const socketsBar = document.createElement("div");
    Object.assign(socketsBar.style, {
      display: "grid",
      gridTemplateColumns: "repeat(9, minmax(0, 1fr))",
      gap: "3px",
    });
    socketsBar.title = "Hub sockets 1–5 (buildings) and turret slots 6–9";
    for (let i = 0; i < SLOTS_PER_HUB; i++) {
      const chip = document.createElement("div");
      Object.assign(chip.style, {
        height: "18px",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: "3px",
        fontSize: "9px",
        fontWeight: "700",
        background: UI.panel,
        border: `1px solid ${i < SOCKETS_PER_HUB ? UI.panelBorder : `${UI.accent}66`}`,
        color: UI.textDim,
      });
      chip.textContent = i < SOCKETS_PER_HUB ? `${i + 1}` : `T${i - SOCKETS_PER_HUB + 1}`;
      socketsBar.appendChild(chip);
      this.socketChips.push(chip);
    }
    this.buildPanel.appendChild(socketsBar);

    const buildGrid = document.createElement("div");
    Object.assign(buildGrid.style, {
      display: "grid",
      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
      gap: "4px",
    });
    for (const id of BUILD_CARD_IDS) {
      const def = BUILDING_BY_ID.get(id);
      const index = BUILDING_INDEX.get(id);
      if (!def || index === undefined) continue;
      const btn = makeButton("", {
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: "2px",
        padding: "5px 6px",
        minHeight: "38px",
        textAlign: "left",
      });
      btn.title = `${def.name} — ${def.role}${def.requiresResourceNode ? " (needs nearby node)" : ""}`;
      const nameEl = document.createElement("span");
      nameEl.textContent = compactBuildingLabel(def);
      Object.assign(nameEl.style, { fontSize: "10px", fontWeight: "700", color: UI.text, lineHeight: "1.1" });
      const costEl = document.createElement("span");
      costEl.textContent = `${def.costSupply}S`;
      Object.assign(costEl.style, {
        fontSize: "10px",
        color: UI.supply,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      btn.append(nameEl, costEl);
      btn.addEventListener("click", () => this.handleBuildClick(def, index));
      buildGrid.appendChild(btn);
      this.buildButtons.push({ def, index, button: btn, cost: costEl });
    }
    this.buildPanel.appendChild(buildGrid);

    this.upgradeBtn = makeButton("Upgrade → T2", {
      width: "100%",
      padding: "5px 8px",
      fontSize: "11px",
      borderColor: `${UI.accent}88`,
    });
    this.upgradeBtn.addEventListener("click", () => this.handleUpgradeClick());
    this.buildPanel.appendChild(this.upgradeBtn);
    card.appendChild(this.buildPanel);

    // Train panel
    this.trainPanel = document.createElement("div");
    Object.assign(this.trainPanel.style, { display: "none", flexDirection: "column", gap: "4px" });
    this.trainGroupsContainer = document.createElement("div");
    Object.assign(this.trainGroupsContainer.style, { display: "flex", flexDirection: "column", gap: "4px" });
    this.trainPanel.appendChild(this.trainGroupsContainer);
    card.appendChild(this.trainPanel);

    // Powers strip (slots 0..3)
    const powersSection = document.createElement("div");
    Object.assign(powersSection.style, {
      display: "flex",
      flexDirection: "column",
      gap: "3px",
      paddingTop: "4px",
      borderTop: `1px solid ${UI.panelBorder}`,
    });
    const powersGrid = document.createElement("div");
    Object.assign(powersGrid.style, {
      display: "grid",
      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
      gap: "4px",
    });
    for (let slot = 0; slot < 4; slot++) {
      const btn = makeButton("", {
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: "2px",
        padding: "4px 5px",
        minHeight: "46px",
        textAlign: "left",
        position: "relative",
      });
      const topLine = document.createElement("div");
      Object.assign(topLine.style, {
        display: "flex",
        justifyContent: "space-between",
        width: "100%",
        fontSize: "9px",
        color: slot === 3 ? UI.accent : UI.textDim,
        fontWeight: "700",
      });
      const slotTag = document.createElement("span");
      slotTag.textContent = slot === 3 ? `[${POWER_KEYS[slot]}] ULT` : `[${POWER_KEYS[slot]}]`;
      const badge = document.createElement("span");
      topLine.append(slotTag, badge);

      const title = document.createElement("span");
      Object.assign(title.style, {
        fontSize: "10px",
        fontWeight: "700",
        color: UI.text,
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        width: "100%",
      });

      const meta = document.createElement("span");
      Object.assign(meta.style, {
        fontSize: "9px",
        color: UI.commandEnergy,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      btn.append(topLine, title, meta);
      btn.addEventListener("click", () => this.handlePowerClick(slot));
      powersGrid.appendChild(btn);
      this.powerSlots.push({ button: btn, title, meta, badge });
    }
    powersSection.appendChild(powersGrid);
    card.appendChild(powersSection);

    // Terraform strip
    const terraRow = document.createElement("div");
    Object.assign(terraRow.style, {
      display: "grid",
      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
      gap: "4px",
      paddingTop: "4px",
      borderTop: `1px solid ${UI.panelBorder}`,
    });
    for (const tb of TERRAFORM_BUTTONS) {
      const btn = makeButton(`${tb.label} (${tb.key})`, {
        padding: "4px 4px",
        fontSize: "10px",
        textAlign: "center",
      });
      btn.dataset.terraform = tb.mode;
      btn.addEventListener("click", () => {
        this.opts.onSetTerraform(tb.mode);
        this.refreshTerraformButtons();
      });
      terraRow.appendChild(btn);
      this.terraformButtons.set(tb.mode, btn);
    }
    card.appendChild(terraRow);
    if (opts.isSpectator) {
      card.style.display = "none";
    }
    root.appendChild(card);

    // ---------------------------------------------------------------- Match Setup Modal
    this.setupOverlay = document.createElement("div");
    this.setupOverlay.id = "hud-setup-modal";
    Object.assign(this.setupOverlay.style, {
      position: "fixed",
      inset: "0",
      display: this.showSetup ? "grid" : "none",
      placeItems: "center",
      background: "rgb(8 12 20 / 72%)",
      backdropFilter: "blur(4px)",
      zIndex: "40",
      pointerEvents: "auto",
    });

    const dialog = document.createElement("div");
    Object.assign(dialog.style, {
      width: "min(360px, calc(100vw - 32px))",
      padding: "18px",
      borderRadius: "12px",
      background: UI.panel,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 18px 48px rgb(0 0 0 / 60%)",
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    });
    const dialogTitle = document.createElement("div");
    dialogTitle.textContent = "Match Setup";
    Object.assign(dialogTitle.style, { fontSize: "16px", fontWeight: "800", letterSpacing: "0.03em" });
    dialog.appendChild(dialogTitle);

    this.modeSelect = makeLabeledSelect(
      dialog,
      "Mode",
      MODE_OPTIONS.map((m) => ({ value: m.id, label: m.label })),
      this.selectedMode,
      (val) => {
        const nextMode: MatchMode = val === "coop" || val === "2v2" ? val : "1v1";
        this.selectedMode = nextMode;
        if ((nextMode === "coop" || nextMode === "2v2") && TWO_PLAYER_MAPS.has(this.selectedMap)) {
          this.selectedMap = "snow-ridge";
          this.mapSelect.value = "snow-ridge";
        }
      },
    );
    this.mapSelect = makeLabeledSelect(
      dialog,
      "Map",
      MAP_OPTIONS.map((m) => ({ value: m.id, label: m.label })),
      this.selectedMap,
      (val) => {
        this.selectedMap = val;
      },
    );
    this.leaderSelect = makeLabeledSelect(
      dialog,
      "Leader",
      LEADERS.map((l) => ({
        value: l.id,
        label: `${l.name} — ${l.faction === "vanguard" ? "Vanguard" : "Verdant"} (${l.playstyle})`,
      })),
      this.selectedLeader,
      (val) => {
        this.selectedLeader = val;
      },
    );
    this.aiSelect = makeLabeledSelect(
      dialog,
      "AI Opponent",
      AI_OPTIONS.map((a) => ({ value: a.id, label: a.label })),
      this.selectedAi,
      (val) => {
        this.selectedAi = val;
      },
    );
    makeLabeledSelect(
      dialog,
      "Disasters",
      [
        { value: "off", label: "Off" },
        { value: "light", label: "Light (Recommended)" },
        { value: "chaos", label: "Chaos (All Hazards)" },
      ],
      this.selectedDisasters,
      (val) => {
        this.selectedDisasters = val === "off" || val === "chaos" ? val : "light";
      },
    );

    makeLabeledSelect(
      dialog,
      "Fog of War",
      [
        { value: "off", label: "Off" },
        { value: "on", label: "On" },
      ],
      this.selectedFog ? "on" : "off",
      (val) => {
        this.selectedFog = val === "on";
      },
    );

    const modalActions = makeRow("8px");
    modalActions.style.marginTop = "4px";
    const cancelBtn = makeButton("Close", { flex: "1", padding: "8px 12px" });
    cancelBtn.addEventListener("click", () => this.toggleSetup(false));
    const startBtn = makeButton("Start Match", {
      flex: "1",
      padding: "8px 12px",
      background: UI.accent,
      color: UI.bg,
      borderColor: UI.accent,
      fontWeight: "800",
    });
    startBtn.id = "hud-start-match-btn";
    startBtn.addEventListener("click", () => {
      this.toggleSetup(false);
      this.opts.onNewMatch({
        map: this.selectedMap,
        leader: this.selectedLeader,
        ai: this.selectedAi,
        mode: this.selectedMode,
        disasters: this.selectedDisasters,
        fog: this.selectedFog,
      });
    });
    modalActions.append(cancelBtn, startBtn);
    dialog.appendChild(modalActions);
    this.setupOverlay.appendChild(dialog);
    root.appendChild(this.setupOverlay);

    // ---------------------------------------------------------------- Victory / Defeat Banner
    this.outcomeOverlay = document.createElement("div");
    this.outcomeOverlay.id = "hud-outcome-banner";
    Object.assign(this.outcomeOverlay.style, {
      position: "fixed",
      inset: "0",
      display: "none",
      placeItems: "center",
      background: "rgb(8 12 20 / 68%)",
      backdropFilter: "blur(3px)",
      zIndex: "35",
      pointerEvents: "auto",
    });

    const outcomeBox = document.createElement("div");
    Object.assign(outcomeBox.style, {
      minWidth: "280px",
      padding: "24px 28px",
      borderRadius: "12px",
      background: UI.panel,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 20px 56px rgb(0 0 0 / 65%)",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      gap: "10px",
      textAlign: "center",
    });
    this.outcomeTitleEl = document.createElement("div");
    Object.assign(this.outcomeTitleEl.style, { fontSize: "28px", fontWeight: "900", letterSpacing: "0.08em" });
    this.outcomeDetailEl = document.createElement("div");
    Object.assign(this.outcomeDetailEl.style, { fontSize: "13px", color: UI.textDim });
    this.statsEl = document.createElement("div");
    this.statsEl.id = "hud-outcome-stats";
    Object.assign(this.statsEl.style, {
      display: "grid",
      gridTemplateColumns: "auto auto",
      gap: "3px 24px",
      fontSize: "13px",
      textAlign: "left",
    });
    const playAgainBtn = makeButton("Play Again (Enter)", {
      marginTop: "6px",
      padding: "8px 20px",
      background: UI.accent,
      color: UI.bg,
      borderColor: UI.accent,
      fontWeight: "800",
    });
    playAgainBtn.id = "hud-play-again-btn";
    playAgainBtn.addEventListener("click", () => this.playAgain());
    const setupBtn = makeButton("Change leader or difficulty", { padding: "6px 12px" });
    setupBtn.addEventListener("click", () => this.toggleSetup(true));
    outcomeBox.append(this.outcomeTitleEl, this.outcomeDetailEl, this.statsEl, playAgainBtn, setupBtn);
    this.outcomeOverlay.appendChild(outcomeBox);
    root.appendChild(this.outcomeOverlay);

    document.body.appendChild(root);

    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("pointerdown", this.onPointerDown, true);

    this.setTab("build");
    this.refreshTerraformButtons();
    this.renderState(null);
  }

  /** Throttled state refresh (~10 Hz, immediate when outcome changes). */
  update(state: MatchStatePayload | null, nowMs = performance.now()): void {
    if (this.disposed) return;
    this.latestState = state;
    const outcomeKey = state?.outcome
      ? `${state.outcome.winnerTeam}:${state.outcome.reason}:${state.outcome.tick}`
      : "";
    const outcomeChanged = outcomeKey !== this.lastOutcomeKey;
    if (!outcomeChanged && nowMs - this.lastRenderMs < RENDER_THROTTLE_MS) return;
    this.lastRenderMs = nowMs;
    this.lastOutcomeKey = outcomeKey;
    this.renderState(state);
  }

  setActivePowerSlot(slot: number | null): void {
    this.activePowerSlot = slot;
    if (this.latestState) {
      const player = this.findLocalPlayer(this.latestState);
      this.renderPowers(player, this.latestState.tick);
    } else {
      this.renderPowers(null, 0);
    }
  }

  toggleSetup(force?: boolean): void {
    this.showSetup = force ?? !this.showSetup;
    this.setupOverlay.style.display = this.showSetup ? "grid" : "none";
    if (this.showSetup) {
      this.modeSelect.value = this.selectedMode;
      this.mapSelect.value = this.selectedMap;
      this.leaderSelect.value = this.selectedLeader;
      this.aiSelect.value = this.selectedAi;
    }
    this.opts.onSetupToggle?.(this.showSetup);
  }

  private refreshSpeedControls(): void {
    for (const [speed, btn] of this.speedButtons) {
      const active = speed === this.gameSpeed;
      btn.style.background = active ? `${UI.accent}2b` : UI.panel;
      btn.style.borderColor = active ? UI.accent : UI.panelBorder;
      btn.style.color = active ? UI.accent : UI.textDim;
    }
    if (this.pauseBtn) {
      this.pauseBtn.textContent = this.gamePaused ? "Resume" : "Pause";
      this.pauseBtn.style.background = this.gamePaused ? `${UI.accent}2b` : UI.panel;
      this.pauseBtn.style.borderColor = this.gamePaused ? UI.accent : UI.panelBorder;
      this.pauseBtn.style.color = this.gamePaused ? UI.accent : UI.text;
    }
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey || this.showSetup || this.opts.hotkeysBlocked?.()) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.target instanceof HTMLTextAreaElement) return;
    if (this.latestState?.outcome) {
      // A focused button answers Enter by itself.
      if (e.code === "Enter" && !(e.target instanceof HTMLButtonElement)) this.playAgain();
      return;
    }
    if (this.opts.isSpectator || this.opts.isKeyBound?.(e.code)) {
      if (e.code !== "Escape" || this.menu === "off") return;
    }
    const key = hudKey(e.code, this.menu);
    if (!key) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) this.pressHudKey(key);
  };

  /** A click on the battlefield ends the number-key menu, so digits are control groups again. */
  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.target instanceof HTMLCanvasElement) this.setMenu("off");
  };

  private pressHudKey(key: HudKey): void {
    if (key.type === "power") this.handlePowerClick(key.slot);
    else if (key.type === "menu") this.setMenu(key.menu);
    else if (key.type === "upgrade") this.upgradeBtn.click();
    else {
      const buttons = this.menu === "build" ? this.buildButtons : this.trainButtons;
      buttons[key.index]?.button.click();
    }
  }

  private setMenu(menu: HudMenu): void {
    this.menu = menu;
    if (menu !== "off") this.setTab(menu);
    this.refreshKeyBadges();
  }

  private refreshKeyBadges(): void {
    const badge = (button: HTMLButtonElement, key: string | null): void => {
      button.querySelector("[data-key]")?.remove();
      if (key === null) return;
      const el = document.createElement("span");
      el.dataset.key = key;
      el.textContent = key;
      Object.assign(el.style, {
        position: "absolute",
        top: "-4px",
        right: "-3px",
        padding: "0 4px",
        borderRadius: "4px",
        background: UI.accent,
        color: UI.bg,
        font: "800 10px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      button.style.position = "relative";
      button.appendChild(el);
    };
    this.buildButtons.forEach((ref, i) => {
      badge(ref.button, this.menu === "build" ? String(i + 1) : null);
    });
    this.trainButtons.forEach((ref, i) => {
      badge(ref.button, this.menu === "train" && i < 9 ? String(i + 1) : null);
    });
    this.tabBuildBtn.textContent = this.menu === "build" ? "Build: press 1–8 (Esc)" : "Build (B)";
    this.tabTrainBtn.textContent = this.menu === "train" ? "Train: press 1–9 (Esc)" : "Train (G)";
  }

  private playAgain(): void {
    this.opts.onNewMatch({
      map: this.selectedMap,
      leader: this.selectedLeader,
      ai: this.selectedAi,
      mode: this.selectedMode,
      disasters: this.selectedDisasters,
      fog: this.selectedFog,
    });
  }

  dispose(): void {
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("pointerdown", this.onPointerDown, true);
    this.disposed = true;
    this.root.remove();
  }

  private setTab(tab: "build" | "train"): void {
    const buildActive = tab === "build";
    this.buildPanel.style.display = buildActive ? "flex" : "none";
    this.trainPanel.style.display = buildActive ? "none" : "flex";
    styleTabButton(this.tabBuildBtn, buildActive);
    styleTabButton(this.tabTrainBtn, !buildActive);
  }

  private findLocalPlayer(state: MatchStatePayload): MatchStatePlayer | null {
    return state.players.find((p) => p.slot === this.opts.localPlayer) ?? null;
  }

  private getLeaderPowers(player: MatchStatePlayer | null): (PowerDef | null)[] {
    const id = player?.leader || this.selectedLeader;
    const leader = LEADER_BY_ID.get(id);
    if (!leader) return [null, null, null, null];
    const ids = [...leader.powers, leader.ultimate];
    return ids.map((pid) => POWER_BY_ID.get(pid) ?? null);
  }

  private handleBuildClick(def: BuildingDef, index: number): void {
    const state = this.latestState;
    if (!state) return;
    const hub = findPlayerHub(state, this.opts.localPlayer);
    if (!hub || hub.buildLeft > 0) return;
    const slotType = def.slot === "turret" ? "turret" : "socket";
    const freeSocket = findFreeSocket(
      {
        ...hub,
        sockets: hub.sockets.filter((s) => state.tick - (this.orderedSlots.get(s.slot) ?? -100) >= ORDER_SETTLE_TICKS),
      },
      slotType,
    );
    if (freeSocket < 0) return;
    this.orderedSlots.set(freeSocket, state.tick);
    this.opts.onCommand({
      kind: CommandKind.Build,
      player: this.opts.localPlayer,
      hub: hub.id,
      socket: freeSocket,
      buildingType: index,
    });
  }

  private handleUpgradeClick(): void {
    const state = this.latestState;
    if (!state) return;
    const hub = findPlayerHub(state, this.opts.localPlayer);
    if (!hub || hub.buildLeft > 0) return;
    this.opts.onCommand({
      kind: CommandKind.Build,
      player: this.opts.localPlayer,
      hub: hub.id,
      socket: SOCKET_UPGRADE,
      buildingType: 0,
    });
  }

  private handleTrainClick(def: UnitDef, index: number): void {
    const state = this.latestState;
    if (!state) return;
    const producer = this.findProducerForPlayer(state, def.producedAt);
    if (producer === null) return;
    this.opts.onCommand({
      kind: CommandKind.Train,
      player: this.opts.localPlayer,
      building: producer,
      unitType: index,
      count: 1,
    });
  }

  private findProducerForPlayer(state: MatchStatePayload, buildingId: string): number | null {
    const primary = findPlayerHub(state, this.opts.localPlayer);
    if (primary) {
      const id = findBestProducer(primary, buildingId);
      if (id !== null) return id;
    }
    let bestId: number | null = null;
    let bestLen = Number.POSITIVE_INFINITY;
    for (const hub of state.hubs) {
      if (hub.owner !== this.opts.localPlayer) continue;
      for (const sock of hub.sockets) {
        if (sock.entityId === NO_ENTITY || sock.buildingId !== buildingId || sock.buildLeft > 0) continue;
        if (sock.prodQueue.length < bestLen) {
          bestLen = sock.prodQueue.length;
          bestId = sock.entityId;
        }
      }
    }
    return bestId;
  }

  private handlePowerClick(slot: number): void {
    const state = this.latestState;
    const player = state ? this.findLocalPlayer(state) : null;
    const power = this.getLeaderPowers(player)[slot] ?? null;
    if (!power) return;
    if (player && state) {
      const avail = powerAvailability(player, power, state.tick);
      if (this.activePowerSlot !== slot && (!avail.unlocked || !avail.ready || !avail.afford)) return;
    }
    this.opts.onArmPower(slot, power.targeting);
  }

  private renderState(state: MatchStatePayload | null): void {
    const player = state ? this.findLocalPlayer(state) : null;
    const hub = state ? findPlayerHub(state, this.opts.localPlayer) : null;
    const faction: "vanguard" | "verdant" = player?.faction === 1 ? "verdant" : "vanguard";

    // Top bar
    if (player && state) {
      this.supplyEl.textContent = String(player.supply);
      this.powerEl.textContent = String(player.power);
      this.popEl.textContent = `${player.popUsed}/${player.popCap}`;
      this.tierEl.textContent =
        player.upgradeLeft > 0 ? `T${player.tier} (${Math.ceil(player.upgradeLeft / TICK_HZ)}s)` : `T${player.tier}`;
      this.lpEl.textContent = String(player.lp);
      this.ceEl.textContent = String(player.ce);
      this.clockEl.textContent = formatMatchClock(state.tick);
      this.renderControlPoints(state, player.team);
    } else {
      this.supplyEl.textContent = "--";
      this.powerEl.textContent = "--";
      this.popEl.textContent = "--/--";
      this.tierEl.textContent = "T1";
      this.lpEl.textContent = "--";
      this.ceEl.textContent = "--";
      this.clockEl.textContent = formatMatchClock(state?.tick ?? 0);
      this.renderControlPoints(state, 0);
    }

    // Build section
    this.renderSockets(hub);
    const hasCompletedHub = hub !== null && hub.buildLeft <= 0;
    const ownedBuildingCounts = countOwnedBuildings(state, this.opts.localPlayer);
    for (const ref of this.buildButtons) {
      const blocker = buildBlocker(ref.def, player, hub, ownedBuildingCounts.get(ref.def.id) ?? 0);
      const enabled = blocker === null;
      ref.button.disabled = !enabled;
      ref.button.dataset.lacks = player && player.supply < ref.def.costSupply ? "supply" : "";
      ref.button.style.opacity = enabled ? "1" : "0.55";
      ref.button.style.cursor = enabled ? "pointer" : "not-allowed";
      ref.cost.textContent = blocker ?? `${ref.def.costSupply}S`;
      ref.cost.style.color = enabled ? UI.supply : UI.danger;
    }

    // Tier upgrade button
    if (!player) {
      this.upgradeBtn.disabled = true;
      this.upgradeBtn.style.opacity = "0.48";
      this.upgradeBtn.textContent = "Upgrade Tier";
    } else if (player.tier >= 3) {
      this.upgradeBtn.disabled = true;
      this.upgradeBtn.style.opacity = "0.6";
      this.upgradeBtn.textContent = "Tech Tier 3 (Max)";
    } else if (player.upgradeLeft > 0) {
      this.upgradeBtn.disabled = true;
      this.upgradeBtn.style.opacity = "0.75";
      this.upgradeBtn.textContent = `Upgrading → T${player.tier + 1} (${Math.ceil(player.upgradeLeft / TICK_HZ)}s)`;
    } else {
      const reqPower = RULES.reactorsForTier[player.tier] ?? 0;
      const cost = DEFAULT_TUNING.tierUpgradeCostSupply[player.tier - 1] ?? 0;
      const canUpgrade = hasCompletedHub && player.power >= reqPower && player.supply >= cost;
      this.upgradeBtn.disabled = !canUpgrade;
      this.upgradeBtn.dataset.lacks = player.supply < cost ? "supply" : "";
      this.upgradeBtn.style.opacity = canUpgrade ? "1" : "0.48";
      this.upgradeBtn.style.cursor = canUpgrade ? "pointer" : "not-allowed";
      this.upgradeBtn.textContent = `Upgrade to Tier ${player.tier + 1} · ${cost} Supply · ${reqPower} Power`;
    }

    // Train section
    if (this.renderedFaction !== faction) {
      this.rebuildTrainButtons(faction);
      this.refreshKeyBadges();
    }
    const queueCounts = countQueuedUnits(state, this.opts.localPlayer);
    for (const ref of this.trainButtons) {
      const hasProducer = state !== null && this.findProducerForPlayer(state, ref.def.producedAt) !== null;
      const blocker = trainBlocker(ref.def, player, hasProducer);
      const enabled = blocker === null;
      ref.button.disabled = !enabled;
      ref.button.dataset.lacks = player && player.supply < ref.def.costSupply ? "supply" : "";
      ref.button.style.opacity = enabled ? "1" : "0.55";
      ref.button.style.cursor = enabled ? "pointer" : "not-allowed";
      const tierPrefix = ref.def.tier > 1 ? `T${ref.def.tier} ` : "";
      ref.meta.textContent = blocker ?? `${tierPrefix}${ref.def.costSupply}S · ${ref.def.pop}p`;
      ref.meta.style.color = enabled ? UI.supply : UI.danger;
      const q = queueCounts.get(ref.def.id) ?? 0;
      ref.queue.textContent = q > 0 ? `×${q}` : "";
      ref.queue.style.display = q > 0 ? "inline" : "none";
    }

    // Powers & Terraform
    this.renderPowers(player, state?.tick ?? 0);
    this.refreshTerraformButtons();

    // Outcome banner
    if (state?.outcome) {
      const { winnerTeam, reason, tick } = state.outcome;
      const isDraw = winnerTeam < 0;
      const isVictory = !isDraw && player !== null && winnerTeam === player.team;
      this.outcomeTitleEl.textContent = isDraw ? "DRAW" : isVictory ? "VICTORY" : "DEFEAT";
      this.outcomeTitleEl.style.color = isDraw ? UI.accent : isVictory ? UI.ok : UI.danger;
      const reasonLabel =
        reason === "elimination"
          ? isVictory
            ? "Enemy base destroyed"
            : "Your base was destroyed"
          : reason === "control"
            ? `${isVictory ? "You" : "The enemy"} held the control points`
            : "Time limit";
      this.outcomeDetailEl.textContent = `${reasonLabel} · ${formatMatchClock(tick)}`;
      this.renderStats();
      this.outcomeOverlay.style.display = "grid";
      this.opts.onOutcome?.();
    } else {
      this.outcomeOverlay.style.display = "none";
    }
  }

  private renderStats(): void {
    const stats = this.opts.isSpectator ? undefined : this.opts.getMatchStats?.();
    this.statsEl.replaceChildren();
    if (!stats) return;
    const rows: readonly (readonly [string, number])[] = [
      ["Enemy units destroyed", stats.enemiesDestroyed],
      ["Your units lost", stats.unitsLost],
      ["Units trained", stats.unitsFielded],
      ["Buildings built", stats.buildingsBuilt],
      ["Times you reshaped the ground", stats.terraforms],
      ["Powers cast", stats.powersCast],
    ];
    for (const [label, value] of rows) {
      const name = document.createElement("span");
      name.textContent = label;
      name.style.color = UI.textDim;
      const count = document.createElement("b");
      count.textContent = String(value);
      this.statsEl.append(name, count);
    }
  }

  setTeamPalette(palette: TeamPaletteId): void {
    this.teamPalette = palette;
    if (this.latestState) {
      const p = this.latestState.players.find((pl) => pl.slot === this.opts.localPlayer);
      this.renderControlPoints(this.latestState, p?.team ?? 0);
    }
  }

  private renderControlPoints(state: MatchStatePayload | null, myTeam: number): void {
    this.cpDotsEl.replaceChildren();
    if (!state || state.controlPoints.length === 0) {
      this.cpHoldEl.textContent = "";
      return;
    }
    const palette = TEAM_COLORS[this.teamPalette];
    for (const cp of state.controlPoints) {
      const dot = document.createElement("span");
      const ownerColor =
        cp.ownerTeam === NEUTRAL_TEAM ? UI.panelBorder : (palette[cp.ownerTeam % palette.length] ?? UI.text);
      const borderColor =
        cp.capTeam !== NEUTRAL_TEAM && cp.progressPct > 0
          ? (palette[cp.capTeam % palette.length] ?? UI.text)
          : ownerColor;
      Object.assign(dot.style, {
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        display: "inline-block",
        background: ownerColor,
        border: `2px solid ${borderColor}`,
        boxSizing: "border-box",
      });
      dot.title =
        cp.ownerTeam === NEUTRAL_TEAM ? `CP ${cp.index + 1}: Neutral` : `CP ${cp.index + 1}: Team ${cp.ownerTeam + 1}`;
      this.cpDotsEl.appendChild(dot);
    }
    const summary = formatControlSummary(state, myTeam);
    if (summary.holdingTeam !== null && summary.holdSec !== null) {
      this.cpHoldEl.textContent = `${summary.holdSec}s`;
      this.cpHoldEl.style.color = summary.holdingTeam === myTeam ? UI.ok : UI.danger;
    } else {
      this.cpHoldEl.textContent = `${summary.mine}/${state.controlPoints.length}`;
      this.cpHoldEl.style.color = UI.textDim;
    }
  }

  private renderSockets(hub: MatchStateHub | null): void {
    for (let i = 0; i < this.socketChips.length; i++) {
      const chip = this.socketChips[i];
      if (!chip) continue;
      const entry = hub?.sockets.find((s) => s.slot === i);
      if (!entry || entry.entityId === NO_ENTITY || entry.buildingId === null) {
        chip.textContent = i < SOCKETS_PER_HUB ? `${i + 1}` : `T${i - SOCKETS_PER_HUB + 1}`;
        chip.style.background = UI.panel;
        chip.style.color = UI.textDim;
        chip.style.borderColor = i < SOCKETS_PER_HUB ? UI.panelBorder : `${UI.accent}66`;
        chip.title = i < SOCKETS_PER_HUB ? `Socket ${i + 1}: Empty` : `Turret slot ${i - SOCKETS_PER_HUB + 1}: Empty`;
      } else {
        const building = BUILDING_BY_ID.get(entry.buildingId);
        const abbr = SHORT_BUILDING_NAMES[entry.buildingId] ?? entry.buildingId.slice(0, 3);
        const buildingUp = entry.buildLeft > 0;
        chip.textContent = abbr;
        chip.style.background = buildingUp ? `${UI.accent}2e` : `${UI.ok}28`;
        chip.style.color = buildingUp ? UI.accent : UI.ok;
        chip.style.borderColor = buildingUp ? UI.accent : `${UI.ok}88`;
        chip.title = `${building?.name ?? entry.buildingId}${
          buildingUp ? ` (${Math.ceil(entry.buildLeft / TICK_HZ)}s)` : " (ready)"
        }`;
      }
    }
  }

  private rebuildTrainButtons(faction: "vanguard" | "verdant"): void {
    this.renderedFaction = faction;
    this.trainButtons = [];
    this.trainGroupsContainer.replaceChildren();
    const groups = UNITS_BY_FACTION_PRODUCER[faction];
    for (const group of PRODUCER_GROUPS) {
      const unitList = groups[group.id] ?? [];
      if (unitList.length === 0) continue;
      const row = document.createElement("div");
      Object.assign(row.style, { display: "flex", flexDirection: "column", gap: "2px" });
      const label = document.createElement("div");
      label.textContent = group.label;
      Object.assign(label.style, {
        fontSize: "9px",
        fontWeight: "700",
        color: UI.textDim,
        textTransform: "uppercase",
        letterSpacing: "0.06em",
      });
      const grid = document.createElement("div");
      Object.assign(grid.style, {
        display: "grid",
        gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
        gap: "3px",
      });
      for (const def of unitList) {
        const index = UNIT_INDEX.get(def.id);
        if (index === undefined) continue;
        const btn = makeButton("", {
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-start",
          gap: "1px",
          padding: "4px 5px",
          textAlign: "left",
        });
        btn.title = formatUnitTooltip(def);
        const top = document.createElement("div");
        Object.assign(top.style, {
          display: "flex",
          justifyContent: "space-between",
          width: "100%",
          gap: "2px",
        });
        const name = document.createElement("span");
        name.textContent = def.name;
        Object.assign(name.style, {
          fontSize: "10px",
          fontWeight: "700",
          color: UI.text,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        });
        const queue = document.createElement("span");
        Object.assign(queue.style, {
          fontSize: "9px",
          fontWeight: "800",
          color: UI.accent,
          display: "none",
        });
        top.append(name, queue);

        const meta = document.createElement("span");
        const tierPrefix = def.tier > 1 ? `T${def.tier} ` : "";
        meta.textContent = `${tierPrefix}${def.costSupply}S · ${def.pop}p`;
        Object.assign(meta.style, {
          fontSize: "9px",
          color: UI.supply,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        });
        btn.append(top, meta);
        const tags = unitTraitTags(def);
        if (tags.length > 0) {
          const traitLine = document.createElement("span");
          traitLine.textContent = tags.join(" · ");
          traitLine.dataset.traits = tags.join(",");
          Object.assign(traitLine.style, {
            fontSize: "8.5px",
            color: def.faction === "verdant" ? UI.ok : UI.accent,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            width: "100%",
          });
          btn.appendChild(traitLine);
        }
        btn.addEventListener("click", () => this.handleTrainClick(def, index));
        grid.appendChild(btn);
        this.trainButtons.push({ def, index, button: btn, meta, queue });
      }
      row.append(label, grid);
      this.trainGroupsContainer.appendChild(row);
    }
  }

  private renderPowers(player: MatchStatePlayer | null, tick: number): void {
    const powers = this.getLeaderPowers(player);
    for (let slot = 0; slot < 4; slot++) {
      const ref = this.powerSlots[slot];
      if (!ref) continue;
      const power = powers[slot] ?? null;
      const armed = this.activePowerSlot === slot;
      if (!power) {
        ref.title.textContent = "—";
        ref.meta.textContent = "";
        ref.badge.textContent = "";
        ref.button.disabled = true;
        ref.button.style.opacity = "0.4";
        continue;
      }
      ref.title.textContent = power.name;
      ref.button.title = `${power.name}: ${power.description} (${power.ceCost} CE, unlocks at ${power.unlockLp} LP)`;
      if (!player) {
        ref.meta.textContent = `${power.ceCost}CE`;
        ref.badge.textContent = `${power.unlockLp}LP`;
        ref.button.disabled = true;
        ref.button.style.opacity = "0.45";
        ref.button.style.borderColor = UI.panelBorder;
        continue;
      }
      const avail = powerAvailability(player, power, tick);
      const canClick = armed || (avail.unlocked && avail.ready && avail.afford);
      ref.button.disabled = !canClick;
      ref.button.style.cursor = canClick ? "pointer" : "not-allowed";
      ref.button.style.opacity = armed || (avail.unlocked && avail.ready && avail.afford) ? "1" : "0.48";
      ref.button.style.borderColor = armed ? UI.accent : canClick ? `${UI.commandEnergy}88` : UI.panelBorder;
      ref.button.style.background = armed ? `${UI.accent}28` : UI.panel;
      const blocker = powerBlocker(player, power, tick);
      ref.badge.textContent = armed ? (power.targeting === "line" ? "DRAG MAP" : "CLICK MAP") : (blocker ?? "READY");
      ref.badge.style.color = armed ? UI.accent : blocker === null ? UI.ok : UI.danger;
      ref.meta.textContent = `${power.ceCost} CE`;
      ref.meta.style.color = avail.unlocked && !avail.afford ? UI.danger : UI.commandEnergy;
    }
  }

  private refreshTerraformButtons(): void {
    const active = this.opts.getTerraformMode();
    for (const [mode, btn] of this.terraformButtons) {
      const isActive = mode === active;
      btn.style.background = isActive && mode !== "off" ? `${UI.accent}33` : UI.panel;
      btn.style.borderColor = isActive && mode !== "off" ? UI.accent : UI.panelBorder;
      btn.style.color = isActive && mode !== "off" ? UI.accent : UI.text;
    }
  }
}

// ------------------------------------------------------------------ DOM helpers

function countOwnedBuildings(state: MatchStatePayload | null, player: number): Map<string, number> {
  const counts = new Map<string, number>();
  if (!state) return counts;
  for (const hub of state.hubs) {
    if (hub.owner !== player) continue;
    for (const sock of hub.sockets) {
      if (sock.entityId === NO_ENTITY || !sock.buildingId) continue;
      counts.set(sock.buildingId, (counts.get(sock.buildingId) ?? 0) + 1);
    }
  }
  return counts;
}

function countQueuedUnits(state: MatchStatePayload | null, player: number): Map<string, number> {
  const counts = new Map<string, number>();
  if (!state) return counts;
  for (const hub of state.hubs) {
    if (hub.owner !== player) continue;
    for (const sock of hub.sockets) {
      if (sock.entityId === NO_ENTITY) continue;
      for (const unitId of sock.prodQueue) {
        counts.set(unitId, (counts.get(unitId) ?? 0) + 1);
      }
    }
  }
  return counts;
}

function compactBuildingLabel(def: BuildingDef): string {
  switch (def.id) {
    case "leader_shrine":
      return "Shrine";
    case "turret_ground":
      return "Turret G";
    case "turret_air":
      return "Turret A";
    case "turret_anchor":
      return "Anchor";
    default:
      return def.name;
  }
}

function makeRow(gap: string): HTMLDivElement {
  const div = document.createElement("div");
  Object.assign(div.style, { display: "flex", alignItems: "center", gap });
  return div;
}

function makeStatPill(parent: HTMLElement, label: string, color: string, title: string): HTMLSpanElement {
  const pill = document.createElement("div");
  pill.title = title;
  Object.assign(pill.style, {
    display: "flex",
    alignItems: "baseline",
    gap: "4px",
    padding: "3px 7px",
    borderRadius: "6px",
    background: `${UI.bg}c0`,
    border: `1px solid ${UI.panelBorder}`,
  });
  const key = document.createElement("span");
  key.textContent = label;
  Object.assign(key.style, { fontSize: "9px", fontWeight: "700", color: UI.textDim, letterSpacing: "0.04em" });
  const val = document.createElement("span");
  val.textContent = "--";
  Object.assign(val.style, {
    font: "700 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace",
    color,
  });
  pill.append(key, val);
  parent.appendChild(pill);
  return val;
}

function makeButton(text: string, extraStyle: Partial<CSSStyleDeclaration> = {}): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = text;
  Object.assign(btn.style, {
    borderRadius: "5px",
    border: `1px solid ${UI.panelBorder}`,
    background: UI.panel,
    color: UI.text,
    fontSize: "11px",
    fontWeight: "600",
    fontFamily: "inherit",
    cursor: "pointer",
    boxSizing: "border-box",
    ...extraStyle,
  });
  return btn;
}

function styleTabButton(btn: HTMLButtonElement, active: boolean): void {
  btn.style.background = active ? `${UI.accent}2b` : UI.panel;
  btn.style.borderColor = active ? UI.accent : UI.panelBorder;
  btn.style.color = active ? UI.accent : UI.textDim;
}

function makeLabeledSelect(
  parent: HTMLElement,
  labelText: string,
  options: readonly { value: string; label: string }[],
  initialValue: string,
  onChange: (value: string) => void,
): HTMLSelectElement {
  const wrap = document.createElement("label");
  Object.assign(wrap.style, { display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" });
  const label = document.createElement("span");
  label.textContent = labelText;
  Object.assign(label.style, { color: UI.textDim, fontWeight: "600" });
  const select = document.createElement("select");
  Object.assign(select.style, {
    padding: "7px 8px",
    borderRadius: "6px",
    border: `1px solid ${UI.panelBorder}`,
    background: UI.bg,
    color: UI.text,
    fontSize: "13px",
    fontFamily: "inherit",
  });
  for (const opt of options) {
    const el = document.createElement("option");
    el.value = opt.value;
    el.textContent = opt.label;
    select.appendChild(el);
  }
  select.value = initialValue;
  select.addEventListener("change", () => onChange(select.value));
  wrap.append(label, select);
  parent.appendChild(wrap);
  return select;
}
