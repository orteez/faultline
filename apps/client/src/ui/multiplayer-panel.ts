/**
 * Multiplayer lobby modal and in-match network status HUD strip.
 * Matches the dark-slate / amber visual language of `settings-panel.ts`.
 * Pure view-model formatting is exported separately so unit tests stay DOM-free.
 */

import { UI } from "@faultline/art-tokens";
import { LEADERS } from "@faultline/content";
import type { QuickPingKind } from "@faultline/protocol";
import type { Lobby } from "../net/api-client.ts";
import type { CommandNoticeKind } from "../net/command-gate.ts";
import {
  fallbackPlayerLabel,
  loadPlayerName,
  MAX_DISPLAY_NAME_RUNES,
  type PlayerLabel,
  sanitizePlayerName,
  savePlayerName,
} from "../net/player-name.ts";
import type { QuietPlayer } from "../net/quiet-players.ts";
import type { RelayConnectionState } from "../net/relay-client.ts";
import { DEFAULT_RELAY_URL } from "../net/server-urls.ts";
import { formatTickTime } from "../replay/client-replay.ts";
import type { StoredReplayMeta } from "../replay/replay-store.ts";

export type LobbyMode = "1v1" | "2v2" | "coop";

/** Difficulties a coop host may add. */
export const LOBBY_BOTS = ["easy", "normal", "hard", "brutal"] as const;

export interface NetworkStatusInput {
  inMultiplayer: boolean;
  connectionState: RelayConnectionState;
  rttMs?: number | null;
  inputDelayTicks?: number;
  stalled?: boolean;
  /** Connected, but the sim has not yet reached the match after a reconnect. */
  syncing?: boolean;
  /** What to say about the AI holding, or having held, our slot. */
  command?: CommandNoticeKind | null;
  aiTakeoverPlayers?: readonly number[];
  /** Silent players to show a line for (ADR-0038). */
  quietPlayers?: readonly QuietPlayer[];
  desyncTick?: number | null;
  spectating?: boolean;
  /** Set once the relay ends the match. */
  matchEndText?: string | null;
  /** Why the relay refused us. */
  rejectText?: string | null;
  playerLabel?: PlayerLabel;
}

export interface NetworkStatusView {
  visible: boolean;
  dotColor: "ok" | "warn" | "danger" | "idle";
  dotLabel: string;
  rttText: string;
  delayText: string;
  bannerKind: "none" | "stall" | "reconnecting" | "desync" | "rejected" | "offline" | "ended" | "ai" | "back";
  bannerText: string;
  showDownloadReport: boolean;
  takeoverBadges: string[];
}

export interface LobbySlotRow {
  slot: number;
  text: string;
  /** `text` around the player's name, which is cut short when it does not fit. */
  named?: { before: string; name: string; after: string };
  /** An empty slot a seated player may move to. */
  canMove: boolean;
  /** The coop host may put a bot here, or take this one out. */
  canAddBot?: boolean;
  canRemoveBot?: boolean;
}

export interface LobbyView {
  rows: LobbySlotRow[];
  isHost: boolean;
  ready: boolean;
  canLaunch: boolean;
  leader: string | null;
  statusText: string;
}

const leaderName = (id: string | undefined): string => LEADERS.find((l) => l.id === id)?.name ?? id ?? "";

export function formatLobby(lobby: Lobby): LobbyView {
  const mine = lobby.slots.find((s) => s.slot === lobby.yourSlot);
  const open = lobby.status === "open";
  const full = lobby.slots.every((s) => s.occupied);
  const allReady = full && lobby.slots.every((s) => s.ready);
  const isHost = mine?.host === true;
  const managesBots = open && isHost && lobby.mode === "coop";
  const rows = lobby.slots.map((s) => {
    const prefix = `${s.slot + 1} · Team ${s.team + 1} · `;
    if (!s.occupied) {
      const row = { slot: s.slot, text: `${prefix}open`, canMove: open && mine !== undefined };
      return managesBots ? { ...row, canAddBot: true } : row;
    }
    if (s.bot) {
      const row = { slot: s.slot, text: `${prefix}Bot (${s.bot}) · ${leaderName(s.leader)}`, canMove: false };
      return managesBots ? { ...row, canRemoveBot: true } : row;
    }
    const tags = [s.slot === lobby.yourSlot ? "you" : "", s.host ? "host" : ""].filter(Boolean).join(", ");
    const name = sanitizePlayerName(s.displayName) || "Player";
    const state = s.ready ? "ready" : "not ready";
    const after = `${tags ? ` (${tags})` : ""} · ${leaderName(s.leader)} · ${state}`;
    return { slot: s.slot, text: `${prefix}${name}${after}`, named: { before: prefix, name, after }, canMove: false };
  });
  let statusText = "Launching…";
  if (open) {
    if (!full) statusText = `Waiting for players (${lobby.playerCount}/${lobby.maxPlayers})`;
    else if (!allReady) statusText = "Waiting for everyone to be ready";
    else statusText = isHost ? "Ready to launch" : "Waiting for the host to launch";
  }
  return {
    rows,
    isHost,
    ready: mine?.ready === true,
    canLaunch: open && isHost && allReady,
    leader: mine?.leader ?? null,
    statusText: lobby.fog ? `${statusText} · Fog of war` : statusText,
  };
}

export interface LobbyState {
  joinCode?: string | null;
  shareUrl?: string | null;
  lobby?: Lobby | null;
  /** A create or join is under way. */
  entering?: boolean;
  queuing?: boolean;
  queueText?: string;
  message?: string;
  messageIsError?: boolean;
}

export interface QuickPingToastInput {
  playerId?: number;
  /** How to name the sender; "Player N" without it. */
  sender?: string;
  kind: QuickPingKind;
  x?: number;
  y?: number;
}

/**
 * Room for the buttons a slot row may gain or lose. Otherwise a poll that fills a slot moves Ready and Launch, and a
 * click under way misses them.
 */
const SLOT_ROW_HEIGHT = "28px";

export interface MultiplayerPanelOptions {
  defaultRelayUrl?: string;
  defaultLeader?: string;
  /** Initial state of the private-match fog toggle. */
  defaultFog?: boolean;
  /** This page is playing or watching an online match. */
  inMatch?: boolean;
  /** Where the player's name is remembered; localStorage by default. */
  nameStorage?: Parameters<typeof loadPlayerName>[0];
  /** The leader picker changed. */
  onPickLeader?: (leader: string) => void;
  onPickSlot?: (slot: number) => void;
  onReady?: (ready: boolean) => void;
  /** Coop host: add a bot of this difficulty to `slot`, or remove it (`""`). */
  onSetBot?: (slot: number, bot: string) => void;
  onLeaveLobby?: () => void;
  onCreateMatch?: (mode: LobbyMode) => void;
  onJoinMatch?: (code: string) => void;
  /** The panel was closed on an invite that was not taken up. */
  onDismissInvite?: () => void;
  onQuickPlay?: (mode: LobbyMode) => void;
  onCancelQuickPlay?: () => void;
  onLaunchMatch?: () => void;
  onConnectDirect?: (relayUrl: string, matchId: string) => void;
  onSpectateMatch?: (relayUrl: string, matchId: string) => void;
  onPlayLocalReplay?: (id: string) => void;
  onDownloadDesyncReport?: () => void;
  onQuickPing?: (kind: QuickPingKind) => void;
  onUiClick?: () => void;
}

const HIGH_RTT_WARN_MS = 180;
const DEFAULT_DIRECT_MATCH_ID = "local-1";
const DEFAULT_TOAST_MS = 3500;
/** Keeps a notice with a long name in it on screen. */
const NOTICE_MAX_WIDTH = "min(360px, calc(100vw - 24px))";

const QUICK_PING_BUTTONS: readonly { kind: QuickPingKind; label: string }[] = [
  { kind: "attack", label: "Attack" },
  { kind: "defend", label: "Defend" },
  { kind: "terraform", label: "Terraform" },
  { kind: "omw", label: "OMW" },
];

const QUICK_PING_LABELS: Readonly<Record<QuickPingKind, string>> = {
  attack: "Attack",
  defend: "Defend",
  terraform: "Terraform",
  omw: "On my way",
  danger: "Danger",
};

function dotHex(color: NetworkStatusView["dotColor"]): string {
  switch (color) {
    case "ok":
      return UI.ok;
    case "warn":
      return UI.accent;
    case "danger":
      return UI.danger;
    case "idle":
      return UI.textDim;
  }
}

export function formatNetworkStatus(status: NetworkStatusInput): NetworkStatusView {
  if (!status.inMultiplayer) {
    return {
      visible: false,
      dotColor: "idle",
      dotLabel: "Offline",
      rttText: "—",
      delayText: "—",
      bannerKind: "none",
      bannerText: "",
      showDownloadReport: false,
      takeoverBadges: [],
    };
  }

  const rttText =
    typeof status.rttMs === "number" && Number.isFinite(status.rttMs)
      ? `${Math.max(0, Math.round(status.rttMs))} ms`
      : "—";
  const delayText =
    typeof status.inputDelayTicks === "number" && Number.isFinite(status.inputDelayTicks)
      ? `${Math.max(0, Math.round(status.inputDelayTicks))}t`
      : "—";

  const uniquePlayers = Array.from(new Set(status.aiTakeoverPlayers ?? [])).sort((a, b) => a - b);
  const label = status.playerLabel ?? fallbackPlayerLabel;
  // One line per slot, in slot order.
  const takeoverBadges = [
    ...uniquePlayers.map((slot) => ({ slot, text: `AI commanding ${label(slot)}` })),
    ...(status.quietPlayers ?? []).map(({ slot, takeoverInMs }) => ({
      slot,
      text: `${label(slot)} lost connection — ${
        takeoverInMs > 0 ? `AI takes over in ${Math.ceil(takeoverInMs / 1000)} s` : "AI is taking over"
      }`,
    })),
  ]
    .sort((a, b) => a.slot - b.slot)
    .map((line) => line.text);

  if (status.matchEndText) {
    return {
      visible: true,
      dotColor: "idle",
      dotLabel: "Ended",
      rttText,
      delayText,
      bannerKind: "ended",
      bannerText: status.matchEndText,
      showDownloadReport: status.desyncTick !== null && status.desyncTick !== undefined,
      takeoverBadges,
    };
  }

  if (status.desyncTick !== null && status.desyncTick !== undefined) {
    return {
      visible: true,
      dotColor: "danger",
      dotLabel: "Desync",
      rttText,
      delayText,
      bannerKind: "desync",
      bannerText: `Desync detected at tick ${status.desyncTick}`,
      showDownloadReport: true,
      takeoverBadges,
    };
  }

  if (status.connectionState === "rejected") {
    return {
      visible: true,
      dotColor: "danger",
      dotLabel: "Rejected",
      rttText,
      delayText,
      bannerKind: "rejected",
      bannerText: status.rejectText ?? "Connection rejected",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.connectionState === "reconnecting" || (status.connectionState === "connected" && status.syncing)) {
    return {
      visible: true,
      dotColor: "warn",
      dotLabel: "Reconnecting",
      rttText,
      delayText,
      bannerKind: "reconnecting",
      bannerText: status.spectating ? "Reconnecting…" : "Reconnecting… Your orders are not being sent",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.connectionState === "closed") {
    return {
      visible: true,
      dotColor: "danger",
      dotLabel: "Disconnected",
      rttText,
      delayText,
      bannerKind: "offline",
      bannerText: "Disconnected",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.command === "returning" || status.command === "held") {
    return {
      visible: true,
      dotColor: "warn",
      dotLabel: "AI in command",
      rttText,
      delayText,
      bannerKind: "ai",
      bannerText:
        status.command === "returning"
          ? "The AI is commanding your army. Returning control…"
          : "The AI is commanding your army",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.stalled) {
    return {
      visible: true,
      dotColor: "warn",
      dotLabel: "Stalled",
      rttText,
      delayText,
      bannerKind: "stall",
      bannerText: "Waiting for server…",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.connectionState === "connecting") {
    return {
      visible: true,
      dotColor: "warn",
      dotLabel: "Connecting",
      rttText,
      delayText,
      bannerKind: "none",
      bannerText: "",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  if (status.connectionState === "connected") {
    const highLatency =
      typeof status.rttMs === "number" && Number.isFinite(status.rttMs) && status.rttMs >= HIGH_RTT_WARN_MS;
    return {
      visible: true,
      dotColor: highLatency ? "warn" : "ok",
      dotLabel: status.spectating ? "Spectating" : "Connected",
      rttText,
      delayText,
      bannerKind: status.command === "back" ? "back" : "none",
      bannerText: status.command === "back" ? "You're back in control" : "",
      showDownloadReport: false,
      takeoverBadges,
    };
  }

  return {
    visible: true,
    dotColor: "idle",
    dotLabel: status.spectating ? "Spectating" : "Idle",
    rttText,
    delayText,
    bannerKind: "none",
    bannerText: "",
    showDownloadReport: false,
    takeoverBadges,
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatQuickPingText(ping: QuickPingToastInput | string): string {
  if (typeof ping === "string") return ping;
  const who = ping.sender ?? (ping.playerId !== undefined ? fallbackPlayerLabel(ping.playerId) : "");
  const sender = who ? `${who}: ` : "";
  const label = QUICK_PING_LABELS[ping.kind] ?? ping.kind;
  const coords =
    typeof ping.x === "number" && typeof ping.y === "number" ? ` (${Math.round(ping.x)}, ${Math.round(ping.y)})` : "";
  return `${sender}${label}${coords}`;
}

export class MultiplayerPanel {
  private readonly opts: MultiplayerPanelOptions;
  private readonly modal: HTMLElement | null = null;
  private readonly createdBox: HTMLElement | null = null;
  private readonly codeReadout: HTMLElement | null = null;
  private readonly shareUrlReadout: HTMLElement | null = null;
  private readonly launchBtn: HTMLButtonElement | null = null;
  private readonly readyBtn: HTMLButtonElement | null = null;
  private readonly slotList: HTMLElement | null = null;
  private readonly lobbyStatusEl: HTMLElement | null = null;
  private readonly leaderSelect: HTMLSelectElement | null = null;
  private readonly fogBox: HTMLInputElement | null = null;
  private readonly nameInput: HTMLInputElement | null = null;
  private inMatch = false;
  private readonly inviteHint: HTMLElement | null = null;
  /** An invite link waits for the player to join. */
  private invited = false;
  /** The lobby rows on screen, and what each was built from. */
  private readonly renderedRows: { key: string; line: HTMLElement }[] = [];
  /** Difficulty picked per open slot: the rows are rebuilt whenever anyone joins or readies. */
  private readonly botChoice = new Map<number, string>();
  private readonly quickPlayBtn: HTMLButtonElement | null = null;
  private readonly cancelQueueBtn: HTMLButtonElement | null = null;
  private readonly queueStatusText: HTMLElement | null = null;
  private readonly lobbyMessageEl: HTMLElement | null = null;
  private readonly joinCodeInput: HTMLInputElement | null = null;
  private readonly modeButtons = new Map<LobbyMode, HTMLButtonElement>();
  private readonly recentReplaysList: HTMLElement | null = null;

  private readonly hudStrip: HTMLElement | null = null;
  private readonly dotEl: HTMLElement | null = null;
  private readonly spectatorBadgeEl: HTMLElement | null = null;
  private readonly rttEl: HTMLElement | null = null;
  private readonly delayEl: HTMLElement | null = null;
  private readonly pingRow: HTMLElement | null = null;
  private readonly bannerEl: HTMLElement | null = null;
  private readonly bannerTextEl: HTMLElement | null = null;
  private readonly downloadReportBtn: HTMLButtonElement | null = null;
  private readonly takeoverWrap: HTMLElement | null = null;
  private readonly toastEl: HTMLElement | null = null;

  private _isOpen = false;
  private _lastStatus: NetworkStatusView = formatNetworkStatus({ inMultiplayer: false, connectionState: "idle" });
  private _lobbyState: LobbyState = {};
  private _selectedMode: LobbyMode = "1v1";
  private _recentReplays: StoredReplayMeta[] = [];
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: MultiplayerPanelOptions = {}) {
    this.opts = opts;
    this.inMatch = opts.inMatch === true;
    if (typeof document === "undefined") {
      return;
    }

    // Lobby modal
    const backdrop = document.createElement("div");
    backdrop.id = "multiplayer-modal";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Multiplayer Lobby");
    Object.assign(backdrop.style, {
      position: "fixed",
      inset: "0",
      zIndex: "46",
      display: "none",
      alignItems: "center",
      justifyContent: "center",
      padding: "20px",
      background: "rgb(8 11 18 / 74%)",
      backdropFilter: "blur(5px)",
      font: "13px/1.35 system-ui, -apple-system, 'Segoe UI', sans-serif",
      color: UI.text,
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) this.hide();
    });

    const card = document.createElement("div");
    Object.assign(card.style, {
      width: "min(560px, 100%)",
      maxHeight: "min(86vh, 720px)",
      overflowY: "auto",
      padding: "20px 22px",
      borderRadius: "12px",
      background: UI.bg,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 24px 64px rgb(0 0 0 / 55%)",
      display: "flex",
      flexDirection: "column",
      gap: "16px",
    });

    const header = document.createElement("div");
    Object.assign(header.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      borderBottom: `1px solid ${UI.panelBorder}`,
      paddingBottom: "10px",
    });
    const title = document.createElement("h2");
    title.textContent = "Multiplayer";
    Object.assign(title.style, {
      margin: "0",
      fontSize: "16px",
      fontWeight: "700",
      letterSpacing: "0.02em",
      color: UI.text,
    });
    const closeBtn = this.makeButton("Close", () => this.hide());
    closeBtn.setAttribute("aria-label", "Close multiplayer lobby");
    header.append(title, closeBtn);

    // The name other players see.
    const nameSection = this.makeSection("Player");
    const nameRow = document.createElement("div");
    Object.assign(nameRow.style, { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" });
    const nameLabel = document.createElement("label");
    nameLabel.textContent = "Your name";
    nameLabel.setAttribute("for", "multiplayer-name");
    nameLabel.style.fontSize = "12px";
    const nameInput = this.makeInput("Leave empty for a guest name");
    nameInput.id = "multiplayer-name";
    // Nothing the player did not type here.
    nameInput.setAttribute("autocomplete", "off");
    nameInput.setAttribute("spellcheck", "false");
    nameInput.value = loadPlayerName(opts.nameStorage);
    nameInput.addEventListener("input", (event) => {
      if (!(event as InputEvent).isComposing) {
        const runes = [...nameInput.value];
        if (runes.length > MAX_DISPLAY_NAME_RUNES) nameInput.value = runes.slice(0, MAX_DISPLAY_NAME_RUNES).join("");
      }
      savePlayerName(nameInput.value, opts.nameStorage);
    });
    nameInput.addEventListener("change", () => {
      nameInput.value = sanitizePlayerName(nameInput.value);
      savePlayerName(nameInput.value, opts.nameStorage);
    });
    nameRow.append(nameLabel, nameInput);
    const inviteHint = document.createElement("div");
    inviteHint.id = "multiplayer-invite";
    inviteHint.setAttribute("role", "status");
    Object.assign(inviteHint.style, { display: "none", fontSize: "12px", color: UI.accent });
    nameInput.setAttribute("aria-describedby", inviteHint.id);
    nameSection.append(nameRow, inviteHint);
    this.inviteHint = inviteHint;
    this.nameInput = nameInput;

    // Mode selector (1v1 / 2v2)
    const modeSection = this.makeSection("Mode");
    const modeRow = document.createElement("div");
    Object.assign(modeRow.style, { display: "flex", alignItems: "center", gap: "8px" });
    for (const mode of ["1v1", "2v2", "coop"] as const) {
      const btn = this.makeButton(mode, () => {
        if (this._selectedMode === mode) return;
        this.opts.onUiClick?.();
        this._selectedMode = mode;
        this.renderModeSelector();
      });
      btn.setAttribute("data-mode", mode);
      modeRow.appendChild(btn);
      this.modeButtons.set(mode, btn);
    }
    const leaderSelect = document.createElement("select");
    leaderSelect.setAttribute("aria-label", "Leader");
    Object.assign(leaderSelect.style, {
      marginLeft: "auto",
      padding: "5px 8px",
      borderRadius: "7px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
    });
    for (const leader of LEADERS) {
      const option = document.createElement("option");
      option.value = leader.id;
      option.textContent = leader.name;
      leaderSelect.appendChild(option);
    }
    leaderSelect.value = opts.defaultLeader ?? "terra";
    leaderSelect.addEventListener("change", () => this.opts.onPickLeader?.(leaderSelect.value));
    modeRow.appendChild(leaderSelect);
    modeSection.appendChild(modeRow);

    // Quick Play
    const quickSection = this.makeSection("Quick Play");
    const quickRow = document.createElement("div");
    Object.assign(quickRow.style, { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" });
    const quickPlayBtn = this.makeAccentButton("Quick Play 1v1", () => {
      this.opts.onUiClick?.();
      this.opts.onQuickPlay?.(this._selectedMode);
    });
    const cancelQueueBtn = this.makeButton("Cancel", () => {
      this.opts.onUiClick?.();
      this.opts.onCancelQuickPlay?.();
    });
    cancelQueueBtn.style.display = "none";
    const queueStatusText = document.createElement("span");
    Object.assign(queueStatusText.style, { color: UI.textDim, fontSize: "12px" });
    quickRow.append(quickPlayBtn, cancelQueueBtn, queueStatusText);
    quickSection.appendChild(quickRow);

    // Create Private Match
    const createSection = this.makeSection("Private Match");
    const createBtn = this.makeButton("Create Private Match", () => {
      this.opts.onUiClick?.();
      this.opts.onCreateMatch?.(this._selectedMode);
    });
    const fogLabel = document.createElement("label");
    Object.assign(fogLabel.style, { display: "flex", alignItems: "center", gap: "8px", fontSize: "12px" });
    const fogBox = document.createElement("input");
    fogBox.type = "checkbox";
    fogBox.id = "multiplayer-fog";
    fogBox.checked = opts.defaultFog === true;
    this.fogBox = fogBox;
    const fogText = document.createElement("span");
    fogText.textContent = "Fog of war";
    fogLabel.append(fogBox, fogText);
    const createdBox = document.createElement("div");
    Object.assign(createdBox.style, {
      display: "none",
      flexDirection: "column",
      gap: "8px",
      padding: "10px",
      borderRadius: "8px",
      background: UI.panel,
      border: `1px solid ${UI.panelBorder}`,
    });
    const codeRow = document.createElement("div");
    Object.assign(codeRow.style, { display: "flex", alignItems: "center", gap: "8px" });
    const codeLabel = document.createElement("span");
    codeLabel.textContent = "Code:";
    codeLabel.style.color = UI.textDim;
    const codeReadout = document.createElement("code");
    Object.assign(codeReadout.style, {
      padding: "3px 8px",
      borderRadius: "6px",
      background: UI.bg,
      border: `1px solid ${UI.panelBorder}`,
      color: UI.accent,
      fontWeight: "700",
      letterSpacing: "0.08em",
    });
    const copyCodeBtn = this.makeButton("Copy Code", () => {
      this.copyText(this._lobbyState.joinCode ?? "");
      this.opts.onUiClick?.();
    });
    codeRow.append(codeLabel, codeReadout, copyCodeBtn);

    const shareRow = document.createElement("div");
    Object.assign(shareRow.style, { display: "flex", alignItems: "center", gap: "8px" });
    const shareUrlReadout = document.createElement("span");
    Object.assign(shareUrlReadout.style, {
      flex: "1",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      color: UI.textDim,
      fontSize: "12px",
    });
    const copyUrlBtn = this.makeButton("Copy Link", () => {
      this.copyText(this._lobbyState.shareUrl ?? "");
      this.opts.onUiClick?.();
    });
    shareRow.append(shareUrlReadout, copyUrlBtn);

    const launchBtn = this.makeAccentButton("Launch", () => {
      this.opts.onUiClick?.();
      this.opts.onLaunchMatch?.();
    });
    const slotList = document.createElement("div");
    Object.assign(slotList.style, { display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" });
    const lobbyStatusEl = document.createElement("span");
    Object.assign(lobbyStatusEl.style, { color: UI.textDim, fontSize: "12px" });
    const readyBtn = this.makeButton("Ready", () => {
      this.opts.onUiClick?.();
      const lobby = this._lobbyState.lobby;
      if (lobby) this.opts.onReady?.(!formatLobby(lobby).ready);
    });
    const leaveBtn = this.makeButton("Leave", () => {
      this.opts.onUiClick?.();
      this.opts.onLeaveLobby?.();
    });
    const actionRow = document.createElement("div");
    Object.assign(actionRow.style, { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" });
    actionRow.append(readyBtn, launchBtn, leaveBtn, lobbyStatusEl);
    createdBox.append(codeRow, shareRow, slotList, actionRow);
    createSection.append(createBtn, fogLabel, createdBox);

    // Join by Code
    const joinSection = this.makeSection("Join by Code");
    const joinRow = document.createElement("div");
    Object.assign(joinRow.style, { display: "flex", gap: "8px" });
    const joinCodeInput = this.makeInput("Enter join code");
    const join = (): void => {
      const code = joinCodeInput.value.trim();
      if (!code) return;
      this.opts.onUiClick?.();
      this.opts.onJoinMatch?.(code);
    };
    const joinBtn = this.makeButton("Join", join);
    // Enter in the name field takes up the code below it.
    this.nameInput?.addEventListener("keydown", (event) => {
      const key = event as KeyboardEvent;
      if (key.key === "Enter" && !key.isComposing) join();
    });
    joinRow.append(joinCodeInput, joinBtn);
    joinSection.appendChild(joinRow);

    // Direct Relay URL (local testing)
    const directSection = this.makeSection("Direct Relay URL");
    const directRow = document.createElement("div");
    Object.assign(directRow.style, { display: "flex", gap: "8px", flexWrap: "wrap" });
    const relayUrlInput = this.makeInput(opts.defaultRelayUrl ?? DEFAULT_RELAY_URL);
    relayUrlInput.value = opts.defaultRelayUrl ?? DEFAULT_RELAY_URL;
    relayUrlInput.style.flex = "2";
    const directMatchInput = this.makeInput("Match ID");
    directMatchInput.value = DEFAULT_DIRECT_MATCH_ID;
    directMatchInput.style.flex = "1";
    const connectBtn = this.makeButton("Direct Connect", () => {
      const url = relayUrlInput.value.trim();
      const matchId = directMatchInput.value.trim() || DEFAULT_DIRECT_MATCH_ID;
      if (!url) return;
      this.opts.onUiClick?.();
      this.opts.onConnectDirect?.(url, matchId);
    });
    const spectateBtn = this.makeButton("Spectate Match", () => {
      const url = relayUrlInput.value.trim();
      const matchId = directMatchInput.value.trim() || DEFAULT_DIRECT_MATCH_ID;
      if (!url) return;
      this.opts.onUiClick?.();
      this.opts.onSpectateMatch?.(url, matchId);
    });
    directRow.append(relayUrlInput, directMatchInput, connectBtn, spectateBtn);
    directSection.appendChild(directRow);

    // Recent Replays
    const recentSection = this.makeSection("Recent Replays");
    const recentReplaysList = document.createElement("div");
    Object.assign(recentReplaysList.style, {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      maxHeight: "180px",
      overflowY: "auto",
    });
    recentSection.appendChild(recentReplaysList);

    const lobbyMessageEl = document.createElement("div");
    Object.assign(lobbyMessageEl.style, {
      display: "none",
      fontSize: "12px",
      padding: "8px 10px",
      borderRadius: "8px",
      background: UI.panel,
      border: `1px solid ${UI.panelBorder}`,
    });

    card.append(
      header,
      nameSection,
      modeSection,
      quickSection,
      createSection,
      joinSection,
      directSection,
      recentSection,
      lobbyMessageEl,
    );
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    // In-match network HUD strip
    const hudStrip = document.createElement("div");
    hudStrip.id = "network-hud-strip";
    Object.assign(hudStrip.style, {
      position: "fixed",
      top: "52px",
      right: "12px",
      zIndex: "26",
      display: "none",
      flexDirection: "column",
      alignItems: "flex-end",
      gap: "6px",
      font: "12px/1.25 system-ui, -apple-system, 'Segoe UI', sans-serif",
      color: UI.text,
      pointerEvents: "none",
    });

    const statsRow = document.createElement("div");
    Object.assign(statsRow.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      padding: "5px 10px",
      borderRadius: "999px",
      background: "rgb(15 20 32 / 86%)",
      border: `1px solid ${UI.panelBorder}`,
      pointerEvents: "auto",
    });
    const dotEl = document.createElement("span");
    Object.assign(dotEl.style, {
      width: "8px",
      height: "8px",
      borderRadius: "999px",
      background: UI.textDim,
    });
    const spectatorBadgeEl = document.createElement("span");
    spectatorBadgeEl.textContent = "Spectating";
    Object.assign(spectatorBadgeEl.style, {
      display: "none",
      padding: "2px 6px",
      borderRadius: "999px",
      background: "rgb(255 176 32 / 18%)",
      border: `1px solid ${UI.accent}`,
      color: UI.accent,
      fontSize: "10.5px",
      fontWeight: "700",
      letterSpacing: "0.04em",
    });
    const rttEl = document.createElement("span");
    rttEl.style.fontVariantNumeric = "tabular-nums";
    rttEl.textContent = "—";
    const sepEl = document.createElement("span");
    sepEl.textContent = "·";
    sepEl.style.color = UI.textDim;
    const delayEl = document.createElement("span");
    delayEl.style.fontVariantNumeric = "tabular-nums";
    delayEl.style.color = UI.textDim;
    delayEl.textContent = "—";
    statsRow.append(dotEl, spectatorBadgeEl, rttEl, sepEl, delayEl);

    const pingRow = document.createElement("div");
    Object.assign(pingRow.style, {
      display: "flex",
      gap: "4px",
      pointerEvents: "auto",
    });
    for (const item of QUICK_PING_BUTTONS) {
      const btn = this.makeButton(item.label, () => {
        this.opts.onUiClick?.();
        this.opts.onQuickPing?.(item.kind);
      });
      Object.assign(btn.style, {
        padding: "3px 8px",
        fontSize: "11px",
        background: "rgb(26 33 51 / 90%)",
      });
      pingRow.appendChild(btn);
    }

    const bannerEl = document.createElement("div");
    Object.assign(bannerEl.style, {
      display: "none",
      alignItems: "center",
      gap: "8px",
      padding: "6px 10px",
      borderRadius: "8px",
      background: "rgb(26 33 51 / 94%)",
      border: `1px solid ${UI.accent}`,
      pointerEvents: "auto",
      fontWeight: "600",
    });
    const bannerTextEl = document.createElement("span");
    bannerTextEl.setAttribute("role", "status");
    const downloadReportBtn = this.makeButton("Download Report", () => {
      this.opts.onUiClick?.();
      this.opts.onDownloadDesyncReport?.();
    });
    downloadReportBtn.style.display = "none";
    downloadReportBtn.style.borderColor = UI.danger;
    downloadReportBtn.style.color = UI.danger;
    bannerEl.append(bannerTextEl, downloadReportBtn);

    const takeoverWrap = document.createElement("div");
    takeoverWrap.id = "network-slot-badges";
    Object.assign(takeoverWrap.style, {
      display: "flex",
      flexDirection: "column",
      alignItems: "flex-end",
      gap: "4px",
    });

    const toastEl = document.createElement("div");
    toastEl.setAttribute("role", "status");
    Object.assign(toastEl.style, {
      display: "none",
      padding: "5px 10px",
      borderRadius: "8px",
      background: "rgb(15 20 32 / 92%)",
      border: `1px solid ${UI.power}`,
      color: UI.power,
      maxWidth: NOTICE_MAX_WIDTH,
      overflowWrap: "anywhere",
      fontWeight: "600",
    });

    hudStrip.append(statsRow, pingRow, bannerEl, takeoverWrap, toastEl);
    document.body.appendChild(hudStrip);

    this.modal = backdrop;
    this.createdBox = createdBox;
    this.codeReadout = codeReadout;
    this.shareUrlReadout = shareUrlReadout;
    this.launchBtn = launchBtn;
    this.readyBtn = readyBtn;
    this.slotList = slotList;
    this.lobbyStatusEl = lobbyStatusEl;
    this.leaderSelect = leaderSelect;
    this.quickPlayBtn = quickPlayBtn;
    this.cancelQueueBtn = cancelQueueBtn;
    this.queueStatusText = queueStatusText;
    this.lobbyMessageEl = lobbyMessageEl;
    this.joinCodeInput = joinCodeInput;
    this.recentReplaysList = recentReplaysList;
    this.hudStrip = hudStrip;
    this.dotEl = dotEl;
    this.spectatorBadgeEl = spectatorBadgeEl;
    this.rttEl = rttEl;
    this.delayEl = delayEl;
    this.pingRow = pingRow;
    this.bannerEl = bannerEl;
    this.bannerTextEl = bannerTextEl;
    this.downloadReportBtn = downloadReportBtn;
    this.takeoverWrap = takeoverWrap;
    this.toastEl = toastEl;

    this.renderModeSelector();
    this.renderRecentReplays();
    this.syncNameField();
  }

  /** The name to play under; "" for a guest name the server makes up. */
  get displayName(): string {
    return sanitizePlayerName(this.nameInput?.value);
  }

  get isOpen(): boolean {
    return this._isOpen;
  }

  /** The fog toggle for a new private match. Quick play is always without fog. */
  get selectedFog(): boolean {
    return this.fogBox?.checked === true;
  }

  get selectedLeader(): string {
    return this.leaderSelect?.value || this.opts.defaultLeader || "terra";
  }

  get networkStatus(): NetworkStatusView {
    return this._lastStatus;
  }

  show(): void {
    this._isOpen = true;
    if (this.modal) this.modal.style.display = "flex";
  }

  hide(): void {
    this._isOpen = false;
    if (this.modal) this.modal.style.display = "none";
    if (this.invited) {
      this.endInvite();
      if (this.joinCodeInput) this.joinCodeInput.value = "";
      this.opts.onDismissInvite?.();
    }
  }

  /** Opens on an invite link: the code is filled in, and the player picks a name before joining. */
  invite(code: string): void {
    this.show();
    this.invited = true;
    if (this.joinCodeInput) this.joinCodeInput.value = code;
    if (this.inviteHint) {
      this.inviteHint.textContent = `You're invited to lobby ${code}. Pick a name, then press Join.`;
      this.inviteHint.style.display = "block";
    }
    this.nameInput?.focus();
  }

  private endInvite(): void {
    this.invited = false;
    if (this.inviteHint) this.inviteHint.style.display = "none";
  }

  toggle(force?: boolean): void {
    const next = force ?? !this._isOpen;
    if (next) this.show();
    else this.hide();
  }

  setLobbyState(state: LobbyState): void {
    this._lobbyState = { ...this._lobbyState, ...state };
    const s = this._lobbyState;
    this.syncNameField();
    // Joining, creating or queuing answers an invite.
    if (this.invited && (s.entering || s.queuing || s.joinCode)) this.endInvite();
    if (this.createdBox && this.codeReadout && this.shareUrlReadout) {
      const hasCode = Boolean(s.joinCode);
      this.createdBox.style.display = hasCode ? "flex" : "none";
      this.codeReadout.textContent = s.joinCode ?? "";
      this.shareUrlReadout.textContent = s.shareUrl ?? "";
      this.renderLobby(s.lobby ?? null);
    }
    if (this.quickPlayBtn && this.cancelQueueBtn && this.queueStatusText) {
      const queuing = Boolean(s.queuing);
      this.syncQuickPlay();
      this.cancelQueueBtn.style.display = queuing ? "inline-flex" : "none";
      this.queueStatusText.textContent = queuing ? (s.queueText ?? "Searching for opponent…") : "";
    }
    if (this.lobbyMessageEl) {
      if (s.message) {
        this.lobbyMessageEl.style.display = "block";
        this.lobbyMessageEl.textContent = s.message;
        this.lobbyMessageEl.style.color = s.messageIsError ? UI.danger : UI.textDim;
        this.lobbyMessageEl.style.borderColor = s.messageIsError ? UI.danger : UI.panelBorder;
      } else {
        this.lobbyMessageEl.style.display = "none";
      }
    }
    if (this.joinCodeInput && s.joinCode === null) {
      this.joinCodeInput.value = "";
    }
  }

  setRecentReplays(items: readonly StoredReplayMeta[]): void {
    this._recentReplays = items.slice();
    this.renderRecentReplays();
  }

  setNetworkStatus(status: NetworkStatusInput): NetworkStatusView {
    const view = formatNetworkStatus(status);
    this._lastStatus = view;
    const inMatch = status.inMultiplayer && !status.matchEndText;
    if (inMatch !== this.inMatch) {
      this.inMatch = inMatch;
      this.syncNameField();
    }
    if (!this.hudStrip || !this.dotEl || !this.rttEl || !this.delayEl || !this.bannerEl || !this.bannerTextEl) {
      return view;
    }
    this.hudStrip.style.display = view.visible ? "flex" : "none";
    if (!view.visible) return view;

    const spectating = Boolean(status.spectating);
    if (this.spectatorBadgeEl) {
      this.spectatorBadgeEl.style.display = spectating ? "inline-flex" : "none";
    }
    if (this.pingRow) {
      this.pingRow.style.display = spectating ? "none" : "flex";
    }

    this.dotEl.style.background = dotHex(view.dotColor);
    this.dotEl.title = view.dotLabel;
    this.rttEl.textContent = view.rttText;
    this.delayEl.textContent = `Delay ${view.delayText}`;

    if (view.bannerKind === "none") {
      this.bannerEl.style.display = "none";
    } else {
      this.bannerEl.style.display = "flex";
      // Writing the same text again would announce it again.
      if (this.bannerTextEl.textContent !== view.bannerText) this.bannerTextEl.textContent = view.bannerText;
      const isDanger = view.bannerKind === "desync" || view.bannerKind === "rejected" || view.bannerKind === "offline";
      this.bannerEl.style.borderColor = isDanger ? UI.danger : UI.accent;
      this.bannerEl.style.color = isDanger ? UI.danger : UI.accent;
    }

    if (this.downloadReportBtn) {
      this.downloadReportBtn.style.display = view.showDownloadReport ? "inline-flex" : "none";
    }

    if (this.takeoverWrap) {
      this.takeoverWrap.replaceChildren();
      for (const badgeText of view.takeoverBadges) {
        const badge = document.createElement("div");
        badge.textContent = badgeText;
        badge.title = badgeText;
        Object.assign(badge.style, {
          maxWidth: NOTICE_MAX_WIDTH,
          // Wraps rather than cuts: a countdown is at the end of its line.
          overflowWrap: "anywhere",
          textAlign: "right",
          padding: "4px 9px",
          borderRadius: "12px",
          background: "rgb(15 20 32 / 92%)",
          border: `1px solid ${UI.accent}`,
          color: UI.accent,
          fontWeight: "600",
          fontSize: "11px",
        });
        this.takeoverWrap.appendChild(badge);
      }
    }
    return view;
  }

  showToast(ping: QuickPingToastInput | string, durationMs = DEFAULT_TOAST_MS): void {
    if (this.toastTimer !== null) {
      globalThis.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (!this.toastEl) return;
    this.toastEl.textContent = formatQuickPingText(ping);
    this.toastEl.style.display = "block";
    this.toastTimer = globalThis.setTimeout(() => {
      this.toastTimer = null;
      if (this.toastEl) this.toastEl.style.display = "none";
    }, durationMs);
  }

  dispose(): void {
    if (this.toastTimer !== null) {
      globalThis.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.modal?.remove();
    this.hudStrip?.remove();
  }

  private renderLobby(lobby: Lobby | null): void {
    if (!lobby || !this.slotList || !this.readyBtn || !this.launchBtn || !this.lobbyStatusEl) return;
    const view = formatLobby(lobby);
    this.lobbyStatusEl.textContent = view.statusText;
    // WebKit drops a click when the pressed button's text node is replaced, so a poll must not rewrite the same label.
    const readyLabel = view.ready ? "Not ready" : "Ready";
    if (this.readyBtn.textContent !== readyLabel) this.readyBtn.textContent = readyLabel;
    this.launchBtn.style.display = view.isHost ? "inline-flex" : "none";
    this.launchBtn.disabled = !view.canLaunch;
    this.launchBtn.style.opacity = view.canLaunch ? "1" : "0.55";
    if (view.leader && this.leaderSelect) this.leaderSelect.value = view.leader;
    // Rebuild only the rows that changed. A click is lost when its button is replaced under the pointer, and a poll can
    // bring another player's pick at any moment.
    if (view.rows.length !== this.renderedRows.length) {
      this.slotList.replaceChildren();
      this.renderedRows.length = 0;
    }
    for (const [i, row] of view.rows.entries()) {
      const key = JSON.stringify(row);
      const shown = this.renderedRows[i];
      if (shown?.key === key) continue;
      const line = document.createElement("div");
      Object.assign(line.style, { display: "flex", alignItems: "center", gap: "8px", minHeight: SLOT_ROW_HEIGHT });
      const text = document.createElement("span");
      if (row.named) {
        // Text nodes around the name, so that the row still reads as one line to assistive tech and to tests.
        const name = document.createElement("span");
        name.textContent = name.title = row.named.name;
        Object.assign(name.style, { overflow: "hidden", textOverflow: "ellipsis" });
        Object.assign(text.style, { display: "flex", minWidth: "0", whiteSpace: "pre" });
        text.append(document.createTextNode(row.named.before), name, document.createTextNode(row.named.after));
      } else {
        text.textContent = row.text;
      }
      line.appendChild(text);
      if (row.canMove) {
        const move = this.makeButton("Move here", () => {
          this.opts.onUiClick?.();
          this.opts.onPickSlot?.(row.slot);
        });
        line.appendChild(move);
      }
      if (row.canAddBot) {
        const difficulty = document.createElement("select");
        difficulty.setAttribute("aria-label", `Bot difficulty for slot ${row.slot + 1}`);
        // Taller than the row by default in some WebKit builds.
        Object.assign(difficulty.style, { boxSizing: "border-box", height: "26px" });
        for (const bot of LOBBY_BOTS) {
          const option = document.createElement("option");
          option.value = bot;
          option.textContent = bot;
          difficulty.appendChild(option);
        }
        difficulty.value = this.botChoice.get(row.slot) ?? "normal";
        difficulty.addEventListener("change", () => this.botChoice.set(row.slot, difficulty.value));
        const add = this.makeButton("Add bot", () => {
          this.opts.onUiClick?.();
          this.opts.onSetBot?.(row.slot, difficulty.value);
        });
        line.append(difficulty, add);
      }
      if (row.canRemoveBot) {
        line.appendChild(
          this.makeButton("Remove bot", () => {
            this.opts.onUiClick?.();
            this.opts.onSetBot?.(row.slot, "");
          }),
        );
      }
      if (shown) shown.line.replaceWith(line);
      else this.slotList.appendChild(line);
      this.renderedRows[i] = { key, line };
    }
  }

  /** A new name is a new guest, which would not hold the seat we have. */
  private syncNameField(): void {
    if (!this.nameInput) return;
    const s = this._lobbyState;
    const off = this.inMatch || Boolean(s.joinCode) || Boolean(s.entering) || Boolean(s.queuing);
    if (this.nameInput.disabled === off) return;
    this.nameInput.disabled = off;
    this.nameInput.style.opacity = off ? "0.55" : "1";
  }

  private renderModeSelector(): void {
    for (const [mode, btn] of this.modeButtons) {
      const active = mode === this._selectedMode;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.style.borderColor = active ? UI.accent : UI.panelBorder;
      btn.style.background = active ? "rgb(255 176 32 / 18%)" : UI.panel;
      btn.style.color = active ? UI.accent : UI.textDim;
    }
    if (this.quickPlayBtn) {
      this.quickPlayBtn.textContent = `Quick Play ${this._selectedMode}`;
    }
    this.syncQuickPlay();
  }

  /** Coop is private lobbies only: its bots are chosen there. */
  private syncQuickPlay(): void {
    if (!this.quickPlayBtn) return;
    const off = Boolean(this._lobbyState.queuing) || this._selectedMode === "coop";
    this.quickPlayBtn.disabled = off;
    this.quickPlayBtn.style.opacity = off ? "0.55" : "1";
  }

  private renderRecentReplays(): void {
    if (!this.recentReplaysList) return;
    this.recentReplaysList.replaceChildren();
    if (this._recentReplays.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = "No local replays yet";
      Object.assign(empty.style, {
        fontSize: "12px",
        color: UI.textDim,
        padding: "6px 2px",
      });
      this.recentReplaysList.appendChild(empty);
      return;
    }
    for (const item of this._recentReplays) {
      const btn = this.makeButton("", () => {
        this.opts.onUiClick?.();
        this.opts.onPlayLocalReplay?.(item.id);
      });
      btn.setAttribute("data-replay-id", item.id);
      Object.assign(btn.style, {
        width: "100%",
        justifyContent: "space-between",
        gap: "12px",
        textAlign: "left",
        padding: "7px 10px",
      });
      const nameSpan = document.createElement("span");
      nameSpan.textContent = item.name;
      Object.assign(nameSpan.style, {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        color: UI.text,
      });
      const metaSpan = document.createElement("span");
      metaSpan.textContent = `${item.mode} · ${formatTickTime(item.ticks)} · ${formatBytes(item.bytes)}`;
      Object.assign(metaSpan.style, {
        color: UI.textDim,
        fontSize: "11px",
        fontWeight: "500",
        whiteSpace: "nowrap",
      });
      btn.append(nameSpan, metaSpan);
      this.recentReplaysList.appendChild(btn);
    }
  }

  private copyText(text: string): void {
    if (!text) return;
    try {
      void navigator.clipboard?.writeText(text);
    } catch {
      // Ignore clipboard permission failures.
    }
  }

  private makeSection(titleText: string): HTMLElement {
    const section = document.createElement("section");
    Object.assign(section.style, { display: "flex", flexDirection: "column", gap: "8px" });
    const heading = document.createElement("h3");
    heading.textContent = titleText;
    Object.assign(heading.style, {
      margin: "0",
      fontSize: "11.5px",
      fontWeight: "700",
      textTransform: "uppercase",
      letterSpacing: "0.06em",
      color: UI.textDim,
    });
    section.appendChild(heading);
    return section;
  }

  private makeInput(placeholder: string): HTMLInputElement {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = placeholder;
    Object.assign(input.style, {
      flex: "1",
      minWidth: "120px",
      padding: "6px 10px",
      borderRadius: "7px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
      font: "12.5px/1.2 system-ui, -apple-system, 'Segoe UI', sans-serif",
    });
    return input;
  }

  private makeButton(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    Object.assign(btn.style, {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "5px 11px",
      borderRadius: "7px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
      font: "600 12px/1.2 system-ui, -apple-system, 'Segoe UI', sans-serif",
      cursor: "pointer",
    });
    btn.addEventListener("click", onClick);
    return btn;
  }

  private makeAccentButton(label: string, onClick: () => void): HTMLButtonElement {
    const btn = this.makeButton(label, onClick);
    btn.style.borderColor = UI.accent;
    btn.style.background = "rgb(255 176 32 / 18%)";
    btn.style.color = UI.accent;
    return btn;
  }
}
