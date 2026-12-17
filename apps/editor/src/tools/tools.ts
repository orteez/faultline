/** Tool catalogue: ids, labels, hotkeys and help text (single source for toolbar, help overlay and keymap). */
import { TerrainType } from "@faultline/map";

export type ToolId =
  "raise" | "lower" | "flatten" | "smooth" | "ramp" | "paint" | "bedrock" | "object" | "select" | "eyedropper";

export interface ToolDef {
  id: ToolId;
  label: string;
  key: string; // single lowercase key
  icon: string; // short glyph for the toolbar
  help: string;
  /** Brush tools show the radius ring and accept [ / ]. */
  brush: boolean;
}

export const TOOLS: readonly ToolDef[] = [
  {
    id: "raise",
    label: "Raise",
    key: "q",
    icon: "▲",
    brush: true,
    help: "Raise ground by strength levels once per stroke (Shift: keep raising while dragging).",
  },
  {
    id: "lower",
    label: "Lower",
    key: "e",
    icon: "▼",
    brush: true,
    help: "Lower ground by strength levels once per stroke (Shift: continuous).",
  },
  {
    id: "flatten",
    label: "Flatten",
    key: "f",
    icon: "▬",
    brush: true,
    help: "Flatten to the height sampled where the stroke starts (Alt+click: sample only).",
  },
  {
    id: "smooth",
    label: "Smooth",
    key: "s",
    icon: "≈",
    brush: true,
    help: "Average heights toward neighbours; softens jagged terraces.",
  },
  {
    id: "ramp",
    label: "Ramp",
    key: "r",
    icon: "⟋",
    brush: true,
    help: "Drag from low to high ground: builds a walkable ramp (sets Ramp flags).",
  },
  {
    id: "paint",
    label: "Paint terrain",
    key: "t",
    icon: "▦",
    brush: true,
    help: "Paint terrain type; 1–6 picks Grass, Forest, Water, Mud, Bedrock, Crystal.",
  },
  {
    id: "bedrock",
    label: "Bedrock lane",
    key: "b",
    icon: "▣",
    brush: true,
    help: "Paint the Bedrock flag (unterraformable lanes). Alt: erase.",
  },
  {
    id: "object",
    label: "Place object",
    key: "o",
    icon: "✚",
    brush: false,
    help: "Place hubs, pads, nodes, control points, props, disaster zones; 1–9 picks the kind.",
  },
  {
    id: "select",
    label: "Select / move",
    key: "v",
    icon: "➚",
    brush: false,
    help: "Click to select, drag to move (mirrored partners follow), Del to delete.",
  },
  {
    id: "eyedropper",
    label: "Eyedropper",
    key: "i",
    icon: "✎",
    brush: false,
    help: "Pick height + terrain under the cursor into Flatten / Paint, then return.",
  },
];

export const TOOL_BY_KEY = new Map(TOOLS.map((t) => [t.key, t.id] as const));
export const TOOL_BY_ID = new Map(TOOLS.map((t) => [t.id, t] as const));

export const TERRAIN_ORDER: readonly { type: TerrainType; label: string }[] = [
  { type: TerrainType.Grass, label: "Grass" },
  { type: TerrainType.Forest, label: "Forest" },
  { type: TerrainType.Water, label: "Water" },
  { type: TerrainType.Mud, label: "Mud" },
  { type: TerrainType.Bedrock, label: "Bedrock" },
  { type: TerrainType.Crystal, label: "Crystal" },
];

export type PlaceKind =
  | "startHub"
  | "expansionPad"
  | "resourceNode"
  | "controlPoint"
  | "prop:rock"
  | "prop:tree"
  | "prop:bridge"
  | "prop:ruin"
  | "prop:wall"
  | "prop:crystal_rock"
  | "disasterZone";

export const PLACE_KINDS: readonly { kind: PlaceKind; label: string }[] = [
  { kind: "startHub", label: "Start hub" },
  { kind: "expansionPad", label: "Expansion pad" },
  { kind: "resourceNode", label: "Resource node" },
  { kind: "controlPoint", label: "Control point" },
  { kind: "prop:rock", label: "Rock" },
  { kind: "prop:tree", label: "Tree" },
  { kind: "prop:crystal_rock", label: "Crystal rock" },
  { kind: "prop:bridge", label: "Bridge" },
  { kind: "prop:ruin", label: "Ruin" },
  { kind: "prop:wall", label: "Wall" },
  { kind: "disasterZone", label: "Disaster zone" },
];

export interface Shortcut {
  keys: string;
  action: string;
  group: string;
}

/** Everything the help overlay lists. Keep in sync with keymap.ts. */
export const SHORTCUTS: readonly Shortcut[] = [
  ...TOOLS.map((t) => ({ keys: t.key.toUpperCase(), action: `${t.label} — ${t.help}`, group: "Tools" })),
  { keys: "1 – 6", action: "Paint tool: terrain type (Grass, Forest, Water, Mud, Bedrock, Crystal)", group: "Tools" },
  { keys: "1 – 9, 0", action: "Place tool: object kind", group: "Tools" },
  { keys: "[  /  ]", action: "Brush radius smaller / bigger", group: "Brush" },
  { keys: "Shift + [  /  ]", action: "Brush strength down / up", group: "Brush" },
  { keys: "Shift + drag", action: "Raise/Lower: continuous (no once-per-stroke cap)", group: "Brush" },
  { keys: "Alt + click", action: "Flatten: sample height · Bedrock: erase flag", group: "Brush" },
  { keys: "Esc", action: "Cancel stroke / close dialog / clear selection", group: "Brush" },
  { keys: "M", action: "Cycle symmetry mode", group: "Symmetry" },
  { keys: "Ctrl + Z", action: "Undo", group: "Edit" },
  { keys: "Ctrl + Shift + Z / Ctrl + Y", action: "Redo", group: "Edit" },
  { keys: "Del / Backspace", action: "Delete selected object (and mirrored partners)", group: "Edit" },
  { keys: "RMB drag / Alt + Shift + LMB drag", action: "Orbit camera", group: "Camera" },
  { keys: "MMB drag / Space + drag", action: "Pan camera", group: "Camera" },
  { keys: "Arrows / W A D (Shift = fast)", action: "Pan camera (S is Smooth)", group: "Camera" },
  { keys: "Wheel", action: "Zoom", group: "Camera" },
  { keys: "Home", action: "Frame whole map", group: "Camera" },
  { keys: "Minimap click / drag", action: "Jump camera", group: "Camera" },
  { keys: "G", action: "Toggle grid", group: "View" },
  {
    keys: "L",
    action: "Cycle overlay (none, passability, connectivity, contours, build zones, disasters)",
    group: "View",
  },
  { keys: "Ctrl + N", action: "New map", group: "File" },
  { keys: "Ctrl + O", action: "Open .fmap / .json (or drop a file on the window)", group: "File" },
  { keys: "Ctrl + S / Ctrl + Shift + S", action: "Save / Save as", group: "File" },
  { keys: "Ctrl + E", action: "Export PNG preview", group: "File" },
  { keys: "Ctrl + Enter", action: "Playtest in the game client", group: "File" },
  { keys: "?", action: "This help", group: "Help" },
];
