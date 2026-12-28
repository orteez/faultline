/**
 * Settings & Accessibility modal: team colorblind palettes, audio levels, reduced motion,
 * tutorial controls, and interactive keybind rebinding.
 */
import { TEAM_COLORS, TEAM_PALETTE_IDS, type TeamPaletteId, UI } from "@faultline/art-tokens";
import {
  type Action,
  DEFAULT_KEYBINDS,
  formatKeyCode,
  type KeyValueStore,
  REBINDABLE_ACTIONS,
  rebindAction,
} from "../input/keybinds.ts";
import { QUALITY_SETTINGS, type QualitySetting, type Tier } from "../render/quality.ts";
import { SHADOW_SETTINGS, type ShadowSetting } from "../render/shadow-quality.ts";

export const SETTINGS_STORAGE_KEY = "faultline.settings.v1";

export interface ClientSettings {
  teamPalette: TeamPaletteId;
  masterVolume: number;
  sfxVolume: number;
  ambientVolume: number;
  muted: boolean;
  reducedMotion: boolean;
  tutorialEnabled: boolean;
  quality: QualitySetting;
  /** An override of the quality tier's shadows and ground; `auto` follows the tier. */
  shadows: ShadowSetting;
}

export const DEFAULT_CLIENT_SETTINGS: Readonly<ClientSettings> = {
  teamPalette: "default",
  masterVolume: 0.7,
  sfxVolume: 0.8,
  ambientVolume: 0.6,
  muted: false,
  reducedMotion: false,
  tutorialEnabled: true,
  quality: "auto",
  shadows: "auto",
};

const VALID_PALETTES: ReadonlySet<string> = new Set(TEAM_PALETTE_IDS);

const PALETTE_LABELS: Readonly<Record<TeamPaletteId, string>> = {
  default: "Default",
  deuteranopia: "Deuteranopia",
  protanopia: "Protanopia",
  tritanopia: "Tritanopia",
};

const QUALITY_LABELS: Readonly<Record<QualitySetting, string>> = {
  auto: "Auto (recommended)",
  low: "Low",
  med: "Medium",
  high: "High",
};

const SHADOW_LABELS: Readonly<Record<ShadowSetting, string>> = {
  auto: "Match quality",
  off: "Off",
  low: "Low",
  high: "High + ground detail",
};

const BARE_MODIFIER_CODES: ReadonlySet<string> = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
]);

function defaultStorage(): KeyValueStore | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function clampUnit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function normalizeSettings(input: Partial<ClientSettings>): ClientSettings {
  const palette =
    typeof input.teamPalette === "string" && VALID_PALETTES.has(input.teamPalette)
      ? (input.teamPalette as TeamPaletteId)
      : DEFAULT_CLIENT_SETTINGS.teamPalette;
  return {
    teamPalette: palette,
    masterVolume: clampUnit(input.masterVolume, DEFAULT_CLIENT_SETTINGS.masterVolume),
    sfxVolume: clampUnit(input.sfxVolume, DEFAULT_CLIENT_SETTINGS.sfxVolume),
    ambientVolume: clampUnit(input.ambientVolume, DEFAULT_CLIENT_SETTINGS.ambientVolume),
    muted: typeof input.muted === "boolean" ? input.muted : DEFAULT_CLIENT_SETTINGS.muted,
    reducedMotion:
      typeof input.reducedMotion === "boolean" ? input.reducedMotion : DEFAULT_CLIENT_SETTINGS.reducedMotion,
    tutorialEnabled:
      typeof input.tutorialEnabled === "boolean" ? input.tutorialEnabled : DEFAULT_CLIENT_SETTINGS.tutorialEnabled,
    quality: QUALITY_SETTINGS.includes(input.quality as QualitySetting)
      ? (input.quality as QualitySetting)
      : DEFAULT_CLIENT_SETTINGS.quality,
    shadows: SHADOW_SETTINGS.includes(input.shadows as ShadowSetting)
      ? (input.shadows as ShadowSetting)
      : DEFAULT_CLIENT_SETTINGS.shadows,
  };
}

export function loadClientSettings(store?: KeyValueStore): ClientSettings {
  const target = store ?? defaultStorage();
  if (!target) return { ...DEFAULT_CLIENT_SETTINGS };
  try {
    const raw = target.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CLIENT_SETTINGS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_CLIENT_SETTINGS };
    }
    return normalizeSettings(parsed as Partial<ClientSettings>);
  } catch {
    return { ...DEFAULT_CLIENT_SETTINGS };
  }
}

export function saveClientSettings(settings: ClientSettings, store?: KeyValueStore): void {
  const target = store ?? defaultStorage();
  if (!target) return;
  try {
    target.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalizeSettings(settings)));
  } catch {
    // Ignore storage quota or security errors.
  }
}

function findBoundCode(binds: Readonly<Record<string, Action>>, action: Action): string {
  for (const [code, bound] of Object.entries(binds)) {
    if (bound === action) return code;
  }
  return "";
}

export interface SettingsPanelOptions {
  initialSettings: ClientSettings;
  initialKeybinds: Readonly<Record<string, Action>>;
  onSettingsChange: (settings: ClientSettings) => void;
  onKeybindsChange: (keybinds: Record<string, Action>) => void;
  onResetTutorial: () => void;
  onUiClick?: () => void;
  onOpenChange?: (open: boolean) => void;
}

export class SettingsPanel {
  private readonly opts: SettingsPanelOptions;
  private readonly root: HTMLElement;
  private readonly paletteButtons = new Map<TeamPaletteId, HTMLButtonElement>();
  private readonly masterSlider: HTMLInputElement;
  private readonly masterValue: HTMLElement;
  private readonly sfxSlider: HTMLInputElement;
  private readonly sfxValue: HTMLElement;
  private readonly ambientSlider: HTMLInputElement;
  private readonly ambientValue: HTMLElement;
  private readonly muteCheckbox: HTMLInputElement;
  private readonly reducedMotionCheckbox: HTMLInputElement;
  private readonly tutorialCheckbox: HTMLInputElement;
  private readonly qualitySelect: HTMLSelectElement;
  private readonly qualityStatus: HTMLElement;
  private readonly shadowSelect: HTMLSelectElement;
  /** The tier being drawn, which Auto's line names. */
  private tier: Tier | null = null;
  private readonly keybindButtons = new Map<Action, HTMLButtonElement>();

  private settings: ClientSettings;
  private keybinds: Record<string, Action>;
  private capturingAction: Action | null = null;
  private _isOpen = false;

  private readonly onWindowKeyDown = (event: KeyboardEvent): void => {
    if (this.capturingAction === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.code === "Escape") {
      this.capturingAction = null;
      this.syncKeybinds();
      this.opts.onUiClick?.();
      return;
    }
    if (BARE_MODIFIER_CODES.has(event.code)) return;
    const action = this.capturingAction;
    this.capturingAction = null;
    this.keybinds = rebindAction(this.keybinds, action, event.code);
    this.syncKeybinds();
    this.opts.onKeybindsChange({ ...this.keybinds });
    this.opts.onUiClick?.();
  };

  constructor(opts: SettingsPanelOptions) {
    this.opts = opts;
    this.settings = normalizeSettings(opts.initialSettings);
    this.keybinds = { ...opts.initialKeybinds };

    const backdrop = document.createElement("div");
    backdrop.id = "settings-modal";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Settings and Accessibility");
    Object.assign(backdrop.style, {
      position: "fixed",
      inset: "0",
      zIndex: "45",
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
      if (event.target === backdrop) this.close();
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

    // Header
    const header = document.createElement("div");
    Object.assign(header.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      borderBottom: `1px solid ${UI.panelBorder}`,
      paddingBottom: "10px",
    });
    const title = document.createElement("h2");
    title.textContent = "Settings & Accessibility";
    Object.assign(title.style, {
      margin: "0",
      fontSize: "16px",
      fontWeight: "700",
      letterSpacing: "0.02em",
      color: UI.text,
    });
    const closeBtn = this.makeButton("Close", () => this.close());
    closeBtn.setAttribute("aria-label", "Close settings");
    header.append(title, closeBtn);

    // Team Color Palette section
    const paletteSection = this.makeSection("Team Color Palette");
    const paletteGrid = document.createElement("div");
    Object.assign(paletteGrid.style, {
      display: "grid",
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
      gap: "8px",
    });
    for (const id of TEAM_PALETTE_IDS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.palette = id;
      Object.assign(btn.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
        padding: "8px 10px",
        borderRadius: "8px",
        border: `1px solid ${UI.panelBorder}`,
        background: UI.panel,
        color: UI.text,
        cursor: "pointer",
        font: "600 12.5px/1.2 system-ui, -apple-system, 'Segoe UI', sans-serif",
      });
      const label = document.createElement("span");
      label.textContent = PALETTE_LABELS[id];
      const swatches = document.createElement("span");
      Object.assign(swatches.style, { display: "flex", gap: "3px" });
      for (const hex of TEAM_COLORS[id].slice(0, 4)) {
        const dot = document.createElement("span");
        Object.assign(dot.style, {
          width: "10px",
          height: "10px",
          borderRadius: "999px",
          background: hex,
          border: "1px solid rgb(255 255 255 / 22%)",
        });
        swatches.appendChild(dot);
      }
      btn.append(label, swatches);
      btn.addEventListener("click", () => {
        this.updateSettings({ teamPalette: id });
        this.opts.onUiClick?.();
      });
      this.paletteButtons.set(id, btn);
      paletteGrid.appendChild(btn);
    }
    paletteSection.appendChild(paletteGrid);

    // Audio section
    const audioSection = this.makeSection("Audio");
    const masterRow = this.makeSliderRow("Master Volume", 0, 100, (val) => {
      this.updateSettings({ masterVolume: val / 100 });
    });
    this.masterSlider = masterRow.slider;
    this.masterValue = masterRow.readout;

    const sfxRow = this.makeSliderRow("SFX Volume", 0, 100, (val) => {
      this.updateSettings({ sfxVolume: val / 100 });
    });
    this.sfxSlider = sfxRow.slider;
    this.sfxValue = sfxRow.readout;

    const ambientRow = this.makeSliderRow("Ambience & drums", 0, 100, (val) => {
      this.updateSettings({ ambientVolume: val / 100 });
    });
    this.ambientSlider = ambientRow.slider;
    this.ambientValue = ambientRow.readout;

    const muteRow = this.makeCheckboxRow("Mute all audio", (checked) => {
      this.updateSettings({ muted: checked });
    });
    this.muteCheckbox = muteRow.checkbox;
    audioSection.append(masterRow.row, sfxRow.row, ambientRow.row, muteRow.row);

    // Graphics section
    const graphicsSection = this.makeSection("Graphics");
    this.qualitySelect = this.makeSelect(
      graphicsSection,
      "Quality",
      "quality",
      QUALITY_SETTINGS,
      QUALITY_LABELS,
      (id) => this.updateSettings({ quality: id }),
    );
    this.qualityStatus = document.createElement("div");
    this.qualityStatus.dataset.qualityStatus = "";
    Object.assign(this.qualityStatus.style, { color: UI.textDim, fontSize: "12px", textAlign: "right" });
    graphicsSection.appendChild(this.qualityStatus);
    this.shadowSelect = this.makeSelect(graphicsSection, "Shadows", "shadows", SHADOW_SETTINGS, SHADOW_LABELS, (id) =>
      this.updateSettings({ shadows: id }),
    );

    // Accessibility & Hints section
    const accessSection = this.makeSection("Accessibility & Hints");
    const motionRow = this.makeCheckboxRow("Reduced motion (disable camera shake)", (checked) => {
      this.updateSettings({ reducedMotion: checked });
      this.opts.onUiClick?.();
    });
    this.reducedMotionCheckbox = motionRow.checkbox;

    const tutorialRow = this.makeCheckboxRow("Show tutorial hints", (checked) => {
      this.updateSettings({ tutorialEnabled: checked });
      this.opts.onUiClick?.();
    });
    this.tutorialCheckbox = tutorialRow.checkbox;
    const resetTutorialBtn = this.makeButton("Reset Tutorial", () => {
      this.updateSettings({ tutorialEnabled: true });
      this.opts.onResetTutorial();
      this.opts.onUiClick?.();
    });
    tutorialRow.row.appendChild(resetTutorialBtn);
    accessSection.append(motionRow.row, tutorialRow.row);

    // Keybinds section
    const keysSection = this.makeSection("Keybinds");
    const keysHeader = document.createElement("div");
    Object.assign(keysHeader.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: "4px",
    });
    const keysHint = document.createElement("span");
    keysHint.textContent = "Click a binding, then press a key (Esc cancels).";
    Object.assign(keysHint.style, { color: UI.textDim, fontSize: "12px" });
    const resetKeysBtn = this.makeButton("Reset Keybinds", () => {
      this.stopCapture();
      this.keybinds = { ...DEFAULT_KEYBINDS };
      this.syncKeybinds();
      this.opts.onKeybindsChange({ ...this.keybinds });
      this.opts.onUiClick?.();
    });
    keysHeader.append(keysHint, resetKeysBtn);
    keysSection.appendChild(keysHeader);

    const keysList = document.createElement("div");
    Object.assign(keysList.style, { display: "flex", flexDirection: "column", gap: "6px" });
    for (const meta of REBINDABLE_ACTIONS) {
      const row = document.createElement("div");
      Object.assign(row.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "6px 10px",
        borderRadius: "8px",
        background: UI.panel,
        border: `1px solid ${UI.panelBorder}`,
      });
      const label = document.createElement("span");
      label.textContent = meta.label;
      const btn = this.makeButton(formatKeyCode(meta.defaultCode), () => {
        this.opts.onUiClick?.();
        if (this.capturingAction === meta.action) {
          this.stopCapture();
          return;
        }
        this.startCapture(meta.action);
      });
      btn.dataset.action = String(meta.action);
      Object.assign(btn.style, { minWidth: "108px", textAlign: "center" });
      this.keybindButtons.set(meta.action, btn);
      row.append(label, btn);
      keysList.appendChild(row);
    }
    keysSection.appendChild(keysList);

    card.append(header, paletteSection, audioSection, graphicsSection, accessSection, keysSection);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    this.root = backdrop;
    this.syncSettings();
    this.syncKeybinds();
  }

  get isOpen(): boolean {
    return this._isOpen;
  }

  open(): void {
    this._isOpen = true;
    this.root.style.display = "flex";
    this.syncSettings();
    this.syncKeybinds();
    this.opts.onOpenChange?.(true);
  }

  close(): void {
    this.stopCapture();
    this._isOpen = false;
    this.root.style.display = "none";
    this.opts.onOpenChange?.(false);
  }

  toggle(force?: boolean): void {
    const next = force ?? !this._isOpen;
    if (next) this.open();
    else this.close();
  }

  setSettings(settings: ClientSettings): void {
    this.settings = normalizeSettings(settings);
    this.syncSettings();
  }

  setKeybinds(binds: Readonly<Record<string, Action>>): void {
    this.keybinds = { ...binds };
    this.syncKeybinds();
  }

  /** Says where Auto stands. */
  setTier(tier: Tier): void {
    this.tier = tier;
    this.syncQualityStatus();
  }

  dispose(): void {
    this.stopCapture();
    this.root.remove();
  }

  private startCapture(action: Action): void {
    if (this.capturingAction === null) {
      window.addEventListener("keydown", this.onWindowKeyDown, true);
    }
    this.capturingAction = action;
    this.syncKeybinds();
  }

  private stopCapture(): void {
    if (this.capturingAction !== null) {
      window.removeEventListener("keydown", this.onWindowKeyDown, true);
      this.capturingAction = null;
      this.syncKeybinds();
    }
  }

  private updateSettings(patch: Partial<ClientSettings>): void {
    this.settings = normalizeSettings({ ...this.settings, ...patch });
    this.syncSettings();
    this.opts.onSettingsChange({ ...this.settings });
  }

  private syncSettings(): void {
    for (const [id, btn] of this.paletteButtons.entries()) {
      const active = this.settings.teamPalette === id;
      btn.setAttribute("aria-pressed", String(active));
      btn.style.borderColor = active ? UI.accent : UI.panelBorder;
      btn.style.background = active ? "rgb(255 176 32 / 14%)" : UI.panel;
    }
    const masterPct = Math.round(this.settings.masterVolume * 100);
    this.masterSlider.value = String(masterPct);
    this.masterValue.textContent = `${masterPct}%`;
    const sfxPct = Math.round(this.settings.sfxVolume * 100);
    this.sfxSlider.value = String(sfxPct);
    this.sfxValue.textContent = `${sfxPct}%`;
    const ambientPct = Math.round(this.settings.ambientVolume * 100);
    this.ambientSlider.value = String(ambientPct);
    this.ambientValue.textContent = `${ambientPct}%`;
    this.muteCheckbox.checked = this.settings.muted;
    this.reducedMotionCheckbox.checked = this.settings.reducedMotion;
    this.tutorialCheckbox.checked = this.settings.tutorialEnabled;
    this.qualitySelect.value = this.settings.quality;
    this.shadowSelect.value = this.settings.shadows;
    this.syncQualityStatus();
  }

  private syncQualityStatus(): void {
    const auto = this.settings.quality === "auto" && this.tier !== null;
    this.qualityStatus.textContent = auto ? `Auto · now ${QUALITY_LABELS[this.tier as Tier]}` : "";
  }

  private makeSelect<T extends string>(
    section: HTMLElement,
    text: string,
    setting: string,
    values: readonly T[],
    labels: Readonly<Record<T, string>>,
    onChange: (value: T) => void,
  ): HTMLSelectElement {
    const row = document.createElement("label");
    Object.assign(row.style, { display: "flex", alignItems: "center", justifyContent: "space-between" });
    const label = document.createElement("span");
    label.textContent = text;
    const select = document.createElement("select");
    select.dataset.setting = setting;
    Object.assign(select.style, {
      padding: "5px 9px",
      borderRadius: "7px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.text,
    });
    for (const id of values) select.add(new Option(labels[id], id));
    select.addEventListener("change", () => {
      onChange(select.value as T);
      this.opts.onUiClick?.();
    });
    row.append(label, select);
    section.appendChild(row);
    return select;
  }

  private syncKeybinds(): void {
    for (const meta of REBINDABLE_ACTIONS) {
      const btn = this.keybindButtons.get(meta.action);
      if (!btn) continue;
      if (this.capturingAction === meta.action) {
        btn.textContent = "Press key…";
        btn.style.borderColor = UI.accent;
        btn.style.color = UI.accent;
      } else {
        const code = findBoundCode(this.keybinds, meta.action);
        btn.textContent = formatKeyCode(code);
        btn.style.borderColor = code ? UI.panelBorder : UI.danger;
        btn.style.color = code ? UI.text : UI.danger;
      }
    }
  }

  private makeSection(titleText: string): HTMLElement {
    const section = document.createElement("section");
    Object.assign(section.style, {
      display: "flex",
      flexDirection: "column",
      gap: "8px",
    });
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

  private makeButton(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    Object.assign(btn.style, {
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

  private makeSliderRow(
    labelText: string,
    min: number,
    max: number,
    onInput: (value: number) => void,
  ): { row: HTMLElement; slider: HTMLInputElement; readout: HTMLElement } {
    const row = document.createElement("label");
    Object.assign(row.style, {
      display: "grid",
      gridTemplateColumns: "120px 1fr 44px",
      alignItems: "center",
      gap: "10px",
    });
    const label = document.createElement("span");
    label.textContent = labelText;
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = String(min);
    slider.max = String(max);
    slider.step = "1";
    Object.assign(slider.style, {
      width: "100%",
      accentColor: UI.accent,
      cursor: "pointer",
    });
    const readout = document.createElement("span");
    Object.assign(readout.style, {
      textAlign: "right",
      color: UI.textDim,
      fontVariantNumeric: "tabular-nums",
      fontSize: "12px",
    });
    slider.addEventListener("input", () => {
      onInput(Number(slider.value));
    });
    row.append(label, slider, readout);
    return { row, slider, readout };
  }

  private makeCheckboxRow(
    labelText: string,
    onChange: (checked: boolean) => void,
  ): { row: HTMLElement; checkbox: HTMLInputElement } {
    const row = document.createElement("div");
    Object.assign(row.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "10px",
    });
    const label = document.createElement("label");
    Object.assign(label.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      cursor: "pointer",
    });
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    Object.assign(checkbox.style, {
      accentColor: UI.accent,
      cursor: "pointer",
    });
    checkbox.addEventListener("change", () => {
      onChange(checkbox.checked);
    });
    const text = document.createElement("span");
    text.textContent = labelText;
    label.append(checkbox, text);
    row.appendChild(label);
    return { row, checkbox };
  }
}
