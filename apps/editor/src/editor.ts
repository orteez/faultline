/**
 * Editor controller: owns the document (map + history + file state), routes viewport input to tools,
 * keeps views (3D, minimap, panels, overlays) in sync and drives validation / autosave.
 */
import {
  applySymmetry,
  type CellPos,
  cloneMap,
  createMap,
  encodeMap,
  type FaultlineMap,
  generateMap,
  type MapMeta,
  type MapObject,
  type PropKind,
  type Symmetry,
  TerrainType,
} from "@faultline/map";
import * as autosave from "./io/autosave.ts";
import { downloadBlob, type FsFileHandle, formatOf, parseMapBytes, saveBytes, serialize } from "./io/files.ts";
import { playtest } from "./io/playtest.ts";
import { computeOverlay, OVERLAYS, type OverlayMode } from "./render/overlays.ts";
import { renderPreview } from "./render/topdown.ts";
import type { Viewport } from "./render/viewport.ts";
import { applyCellDiff, History, type HistoryEntry, StrokeRecorder } from "./state/history.ts";
import { mapBrushes } from "./tools/brushes.ts";
import {
  type BrushSettings,
  capStrokeDelta,
  dispatchRamp,
  dispatchStamp,
  isStampTool,
  stepRadius,
  stepStrength,
  strokePoints,
} from "./tools/dispatch.ts";
import { ghostPoints, imageCell, imageCount, mirrorObject, SYMMETRIES } from "./tools/symmetry.ts";
import { PLACE_KINDS, type PlaceKind, TERRAIN_ORDER, TOOL_BY_ID, TOOL_BY_KEY, type ToolId } from "./tools/tools.ts";
import { confirmDialog, isTyping, toast } from "./ui/dom.ts";
import type { Minimap } from "./ui/minimap.ts";
import type { ValidationResult, Validator } from "./validation/client.ts";

export type EditorEvent =
  "tool" | "brush" | "map" | "meta" | "objects" | "selection" | "history" | "validation" | "view" | "file" | "cursor";

export interface CursorInfo {
  x: number;
  y: number;
  h: number;
  terrain: number;
  flags: number;
}

interface Stroke {
  tool: ToolId;
  rec: StrokeRecorder;
  last: CellPos;
  continuous: boolean;
}

interface MoveDrag {
  primary: MapObject;
  partners: { o: MapObject; k: number }[];
  before: MapObject[];
  grab: CellPos; // offset from object to cursor at drag start
  moved: boolean;
}

const cloneObjects = (os: readonly MapObject[]): MapObject[] => structuredClone(os as MapObject[]);
const cloneMetaObj = (m: MapMeta): MapMeta => structuredClone(m);

export function kebab(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "untitled-map"
  );
}

export function defaultMeta(over: Partial<MapMeta> = {}): MapMeta {
  return {
    id: "untitled-map",
    name: "Untitled map",
    author: "",
    description: "",
    biome: "canyon",
    players: 2,
    teams: 2,
    symmetry: "mirror-x",
    disasterPool: ["flash_flood", "earthquake"],
    tags: [],
    ...over,
  };
}

export class Editor {
  map: FaultlineMap;
  readonly history = new History();
  tool: ToolId = "raise";
  private prevTool: ToolId = "raise";
  readonly brush: BrushSettings = { radius: 3, strength: 1, terrain: TerrainType.Grass, flatHeight: 3, erase: false };
  placeKind: PlaceKind = "startHub";
  selectedId: string | null = null;
  overlay: OverlayMode = "none";
  grid = false;
  fileName: string | null = null;
  fileHandle: FsFileHandle | null = null;
  savedRevision = 0;
  private autosavedRevision = 0;
  validation: ValidationResult | null = null;
  cursor: CursorInfo | null = null;
  private stroke: Stroke | null = null;
  private rampFrom: CellPos | null = null;
  private move: MoveDrag | null = null;
  private overlayTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<EditorEvent, Set<() => void>>();
  viewport!: Viewport;
  minimap!: Minimap;
  validator!: Validator;
  /** Opens dialogs (wired by main.ts to keep this file DOM-light). */
  dialogs!: {
    newMap(): void;
    open(): void;
    saveAs(): void;
    exportPng(): void;
    help(): void;
  };

  constructor(map: FaultlineMap) {
    this.map = map;
  }

  // ---------------------------------------------------------------- events
  on(ev: EditorEvent, f: () => void): void {
    let s = this.listeners.get(ev);
    if (!s) {
      s = new Set();
      this.listeners.set(ev, s);
    }
    s.add(f);
  }
  emit(ev: EditorEvent): void {
    for (const f of this.listeners.get(ev) ?? []) f();
  }

  attach(viewport: Viewport, minimap: Minimap, validator: Validator): void {
    this.viewport = viewport;
    this.minimap = minimap;
    this.validator = validator;
    viewport.setHandlers({
      onPointerDown: (c, e) => this.pointerDown(c, e),
      onPointerMove: (c, e) => this.pointerMove(c, e),
      onPointerUp: (c, e) => this.pointerUp(c, e),
      onCameraChange: () => this.minimap.setCamera(this.viewport.footprint()),
    });
    this.loadMap(this.map, this.fileName, null, true);
    window.addEventListener("keydown", (e) => this.onKey(e));
  }

  get dirty(): boolean {
    return this.history.revision !== this.savedRevision;
  }

  get symmetry(): Symmetry {
    return this.map.meta.symmetry;
  }

  // ---------------------------------------------------------------- document
  loadMap(m: FaultlineMap, fileName: string | null, handle: FsFileHandle | null, keepHistory = false): void {
    this.cancelInteraction();
    this.map = m;
    this.fileName = fileName;
    this.fileHandle = handle;
    if (!keepHistory) this.history.clear();
    this.savedRevision = this.history.revision;
    this.selectedId = null;
    this.validation = null;
    this.brush.radius = Math.min(this.brush.radius, Math.floor(Math.min(m.width, m.height) / 4));
    this.viewport.setMap(m);
    this.minimap.setMap(m);
    this.refreshOverlay(true);
    this.validator.request(0);
    this.emit("map");
    this.emit("file");
    this.emit("history");
    this.emit("selection");
  }

  newMap(opts: {
    meta: MapMeta;
    width: number;
    height: number;
    generate?: { seed: number; roughness: number; water: number };
  }): void {
    let m: FaultlineMap;
    if (opts.generate) {
      m = generateMap({
        seed: opts.generate.seed,
        width: opts.width,
        height: opts.height,
        biome: opts.meta.biome,
        players: opts.meta.players,
        symmetry: opts.meta.symmetry,
        roughness: opts.generate.roughness,
        water: opts.generate.water,
        meta: opts.meta,
      });
    } else m = createMap(opts.meta, opts.width, opts.height);
    this.loadMap(m, null, null);
    toast(opts.generate ? `Generated ${m.width}×${m.height} (seed ${opts.generate.seed})` : "New map", "ok");
  }

  openBytes(name: string, bytes: Uint8Array, handle: FsFileHandle | null): void {
    try {
      const m = parseMapBytes(name, bytes);
      this.loadMap(m, name, handle);
      toast(`Opened ${name}`, "ok");
    } catch (e) {
      toast(`Could not open ${name}: ${(e as Error).message}`, "error", 6000);
    }
  }

  async save(forcePicker = false, format?: "fmap" | "json"): Promise<boolean> {
    const issues = this.validation?.issues ?? [];
    const errors = issues.filter((i) => i.severity === "error");
    if (this.map.meta.tags.includes("ranked") && errors.length > 0) {
      const ok = await confirmDialog(
        "Ranked map has errors",
        `This map is tagged "ranked" but has ${errors.length} validation error(s). Ranked maps must validate cleanly. Remove the "ranked" tag and save?`,
        "Remove tag & save",
      );
      if (!ok) return false;
      this.setMeta({ ...this.map.meta, tags: this.map.meta.tags.filter((t) => t !== "ranked") }, "Remove ranked tag");
    }
    const fmt = format ?? (this.fileName ? formatOf(this.fileName) : "fmap");
    const base = this.fileName?.replace(/\.(fmap|json)$/i, "") ?? this.map.meta.id;
    const name = `${base}.${fmt}`;
    try {
      const bytes = serialize(this.map, fmt);
      const sameFormat = this.fileHandle && formatOf(this.fileHandle.name) === fmt;
      const res = await saveBytes(bytes, name, sameFormat ? this.fileHandle : null, forcePicker);
      if (!res) return false;
      this.fileHandle = res.handle;
      this.fileName = res.name;
      this.savedRevision = this.history.revision;
      await autosave.markClean().catch(() => undefined);
      this.emit("file");
      toast(`Saved ${res.name} (${(bytes.byteLength / 1024).toFixed(1)} KB)`, "ok");
      return true;
    } catch (e) {
      toast(`Save failed: ${(e as Error).message}`, "error", 6000);
      return false;
    }
  }

  /** After restoring an autosave: the document differs from any file on disk. */
  markRestored(): void {
    this.savedRevision = -1;
    this.emit("file");
  }

  async autosaveTick(): Promise<void> {
    if (this.history.revision === this.autosavedRevision || this.stroke) return;
    try {
      await autosave.writeAutosave({
        savedAt: Date.now(),
        name: this.map.meta.name,
        fileName: this.fileName,
        bytes: encodeMap(this.map),
        dirty: this.dirty,
      });
      this.autosavedRevision = this.history.revision;
      this.emit("file");
    } catch (e) {
      console.warn("autosave failed", e);
    }
  }

  get lastAutosave(): number {
    return this.autosavedRevision;
  }

  async exportPreview(pxPerCell = 4, withOverlay = false): Promise<void> {
    const canvas = renderPreview(this.map, pxPerCell, withOverlay ? computeOverlay(this.overlay, this.map) : null);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (blob) downloadBlob(blob, `${this.map.meta.id}.png`);
  }

  async exportScreenshot(): Promise<void> {
    const blob = await this.viewport.screenshot();
    if (blob) downloadBlob(blob, `${this.map.meta.id}-view.png`);
  }

  playtest(): void {
    const errors = (this.validation?.issues ?? []).filter((i) => i.severity === "error").length;
    const w = playtest(this.map);
    if (!w) toast("Pop-up blocked: allow pop-ups to playtest", "warn", 5000);
    else if (errors) toast(`Playtesting with ${errors} validation error(s)`, "warn");
  }

  // ---------------------------------------------------------------- change propagation
  cellsEdited(indices: ArrayLike<number> & Iterable<number>): void {
    if (indices.length === 0) return;
    this.viewport.cellsChanged(indices);
    this.minimap.cellsChanged(indices);
    this.scheduleOverlay();
    this.validator.request();
  }

  objectsEdited(): void {
    this.viewport.objectsChanged();
    this.minimap.objectsChanged();
    const sel = this.selected;
    if (this.selectedId && !sel) this.selectedId = null;
    this.viewport.setSelection(this.selected);
    this.minimap.setSelected(this.selectedId);
    this.scheduleOverlay();
    this.validator.request();
    this.emit("objects");
  }

  private scheduleOverlay(): void {
    if (this.overlay === "none") return;
    if (this.overlayTimer) clearTimeout(this.overlayTimer);
    this.overlayTimer = setTimeout(() => this.refreshOverlay(), this.stroke ? 250 : 120);
  }

  refreshOverlay(now = false): void {
    if (this.overlayTimer) clearTimeout(this.overlayTimer);
    this.overlayTimer = null;
    const run = (): void => {
      const o = computeOverlay(this.overlay, this.map);
      this.viewport.setOverlay(o);
      this.minimap.setOverlay(o);
    };
    if (now) run();
    else requestAnimationFrame(run);
  }

  setOverlay(mode: OverlayMode): void {
    this.overlay = mode;
    this.refreshOverlay(true);
    this.emit("view");
  }

  cycleOverlay(): void {
    const i = OVERLAYS.findIndex((o) => o.mode === this.overlay);
    const next = OVERLAYS[(i + 1) % OVERLAYS.length];
    this.setOverlay(next.mode);
    toast(`Overlay: ${next.label}`);
  }

  setGrid(v: boolean): void {
    this.grid = v;
    this.viewport.setGrid(v);
    this.emit("view");
  }

  setValidation(r: ValidationResult): void {
    this.validation = r;
    this.emit("validation");
  }

  // ---------------------------------------------------------------- meta / objects
  setMeta(next: MapMeta, label = "Edit map info"): void {
    const before = cloneMetaObj(this.map.meta);
    const after = cloneMetaObj(next);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.history.push({ label, meta: { before, after } });
    this.applyMeta(after, before);
  }

  private applyMeta(after: MapMeta, before: MapMeta): void {
    this.map.meta = cloneMetaObj(after);
    if (after.biome !== before.biome) {
      this.viewport.applyBiome();
      this.minimap.repaint();
    }
    this.validator.request(0);
    this.emit("meta");
    this.emit("history");
  }

  setSymmetry(s: Symmetry): void {
    if (s === this.symmetry) return;
    this.setMeta({ ...this.map.meta, symmetry: s }, `Symmetry: ${s}`);
    toast(`Symmetry: ${s}`);
  }

  cycleSymmetry(): void {
    const i = SYMMETRIES.indexOf(this.symmetry);
    this.setSymmetry(SYMMETRIES[(i + 1) % SYMMETRIES.length]);
  }

  /** Copies the symmetry source domain over the whole map (one undo step). */
  applySymmetryNow(): void {
    if (this.symmetry === "none") {
      toast("Symmetry is None");
      return;
    }
    const rec = new StrokeRecorder(this.map);
    rec.touchRect(0, 0, this.map.width - 1, this.map.height - 1);
    const before = cloneObjects(this.map.objects);
    try {
      applySymmetry(this.map);
    } catch (e) {
      toast((e as Error).message, "error");
      return;
    }
    const diff = rec.finish();
    this.history.push({
      label: "Apply symmetry",
      cells: diff ?? undefined,
      objects: { before, after: cloneObjects(this.map.objects) },
    });
    if (diff) this.cellsEdited(diff.idx);
    this.objectsEdited();
    this.emit("history");
    toast(`Mirrored source half → ${diff?.idx.length ?? 0} cells changed`, "ok");
  }

  get selected(): MapObject | null {
    return this.map.objects.find((o) => o.id === this.selectedId) ?? null;
  }

  select(id: string | null): void {
    this.selectedId = id;
    this.viewport.setSelection(this.selected);
    this.minimap.setSelected(id);
    this.emit("selection");
  }

  /** Commits an object-list edit made by `mutate` as one undo step. */
  editObjects(label: string, mutate: (objects: MapObject[]) => void): void {
    const before = cloneObjects(this.map.objects);
    mutate(this.map.objects);
    if (JSON.stringify(before) === JSON.stringify(this.map.objects)) return;
    this.history.push({ label, objects: { before, after: cloneObjects(this.map.objects) } });
    this.objectsEdited();
    this.emit("history");
  }

  /** Symmetric partners of an object with their image index (same kind, within 1 cell of image k). */
  partnersOf(o: MapObject): { o: MapObject; k: number }[] {
    const out: { o: MapObject; k: number }[] = [];
    const n = imageCount(this.symmetry);
    for (let k = 1; k < n; k++) {
      const q = imageCell(this.symmetry, k, o.pos, this.map);
      if (Math.abs(q.x - o.pos.x) <= 1 && Math.abs(q.y - o.pos.y) <= 1) continue; // self-symmetric
      let best: MapObject | null = null;
      let bd = 2;
      for (const c of this.map.objects) {
        if (c.id === o.id || c.kind !== o.kind || out.some((p) => p.o === c)) continue;
        const d = Math.max(Math.abs(c.pos.x - q.x), Math.abs(c.pos.y - q.y));
        if (d < bd) {
          bd = d;
          best = c;
        }
      }
      if (best) out.push({ o: best, k });
    }
    return out;
  }

  private uniqueId(prefix: string): string {
    const ids = new Set(this.map.objects.map((o) => o.id));
    for (let n = 1; ; n++) {
      const id = `${prefix}-${n}`;
      if (!ids.has(id) && ![1, 2, 3].some((k) => ids.has(`${id}~${k}`))) return id;
    }
  }

  private makeObject(kind: PlaceKind, pos: CellPos): MapObject {
    const m = this.map;
    switch (kind) {
      case "startHub": {
        const used = new Set(m.objects.filter((o) => o.kind === "startHub").map((o) => (o as { slot: number }).slot));
        let slot = 0;
        while (used.has(slot) && slot < m.meta.players - 1) slot++;
        return { kind, id: this.uniqueId("hub"), pos, slot, team: slot % Math.max(1, m.meta.teams) };
      }
      case "expansionPad":
        return { kind, id: this.uniqueId("pad"), pos };
      case "resourceNode":
        return { kind, id: this.uniqueId("node"), pos, supply: 1500 };
      case "controlPoint":
        return { kind, id: this.uniqueId("cp"), pos, radius: 4 };
      case "disasterZone":
        return {
          kind,
          id: this.uniqueId("dz"),
          pos,
          radius: 12,
          disasters: m.meta.disasterPool.length ? [...m.meta.disasterPool] : ["earthquake"],
        };
      default: {
        const prop = kind.slice(5) as PropKind;
        const hp =
          prop === "tree" ? 120 : prop === "bridge" ? 600 : prop === "wall" ? 800 : prop === "crystal_rock" ? 400 : 300;
        const o: MapObject = { kind: "prop", id: this.uniqueId(prop.replace("_", "-")), pos, prop, hp, rotation: 0 };
        if (prop === "crystal_rock") o.dropsSupply = 100;
        return o;
      }
    }
  }

  placeObject(pos: CellPos): void {
    const o = this.makeObject(this.placeKind, pos);
    const m = this.map;
    const placed: MapObject[] = [o];
    const n = imageCount(this.symmetry);
    for (let k = 1; k < n; k++) {
      const img = mirrorObject(o, k, this.symmetry, m, m.meta.players, m.meta.teams, `${o.id}~${k}`);
      if (!img) continue;
      if (placed.some((p) => Math.abs(p.pos.x - img.pos.x) <= 1 && Math.abs(p.pos.y - img.pos.y) <= 1)) continue;
      placed.push(img);
    }
    const label = PLACE_KINDS.find((p) => p.kind === this.placeKind)?.label ?? "object";
    this.editObjects(`Place ${label}`, (os) => os.push(...placed));
    this.select(o.id);
  }

  deleteSelected(): void {
    const o = this.selected;
    if (!o) return;
    const ids = new Set([o.id, ...this.partnersOf(o).map((p) => p.o.id)]);
    this.editObjects(`Delete ${o.kind}`, (os) => {
      for (let i = os.length - 1; i >= 0; i--) if (ids.has(os[i].id)) os.splice(i, 1);
    });
    this.select(null);
  }

  /** Field edit on the selected object; non-slot fields propagate to symmetric partners. */
  updateSelected(patch: Partial<MapObject>, label = "Edit object"): void {
    const o = this.selected;
    if (!o) return;
    const partners = this.partnersOf(o);
    this.editObjects(label, () => {
      Object.assign(o, structuredClone(patch));
      const shared = { ...patch } as Record<string, unknown>;
      delete shared.slot;
      delete shared.team;
      delete shared.rotation;
      delete shared.pos;
      delete shared.id;
      for (const p of partners) Object.assign(p.o, structuredClone(shared));
    });
  }

  pickObject(c: { cx: number; cy: number }): MapObject | null {
    let best: MapObject | null = null;
    let bd = Number.POSITIVE_INFINITY;
    for (const o of this.map.objects) {
      const reach = o.kind === "startHub" || o.kind === "expansionPad" ? 5 : o.kind === "disasterZone" ? 3 : 3;
      const d = Math.hypot(o.pos.x + 0.5 - c.cx, o.pos.y + 0.5 - c.cy);
      if (d <= reach && d < bd) {
        bd = d;
        best = o;
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- undo / redo
  private applyEntry(e: HistoryEntry, dir: "undo" | "redo"): void {
    if (e.cells) this.cellsEdited(applyCellDiff(this.map, e.cells, dir));
    if (e.objects) {
      this.map.objects = cloneObjects(dir === "undo" ? e.objects.before : e.objects.after);
      this.objectsEdited();
    }
    if (e.meta) {
      const after = dir === "undo" ? e.meta.before : e.meta.after;
      const before = dir === "undo" ? e.meta.after : e.meta.before;
      this.applyMeta(after, before);
    }
  }

  undo(): void {
    if (this.stroke) return;
    const e = this.history.undo();
    if (!e) {
      toast("Nothing to undo");
      return;
    }
    this.applyEntry(e, "undo");
    this.emit("history");
    toast(`Undo: ${e.label}`);
  }

  redo(): void {
    if (this.stroke) return;
    const e = this.history.redo();
    if (!e) {
      toast("Nothing to redo");
      return;
    }
    this.applyEntry(e, "redo");
    this.emit("history");
    toast(`Redo: ${e.label}`);
  }

  // ---------------------------------------------------------------- tools
  setTool(t: ToolId): void {
    if (t === this.tool) return;
    this.cancelInteraction();
    if (t === "eyedropper") this.prevTool = this.tool;
    this.tool = t;
    this.viewport.setRings(null, 0);
    this.emit("tool");
  }

  setBrush(patch: Partial<BrushSettings>): void {
    Object.assign(this.brush, patch);
    this.emit("brush");
    this.refreshCursorRings();
  }

  private lastHover: { cx: number; cy: number } | null = null;

  private refreshCursorRings(): void {
    const c = this.lastHover;
    if (!c) {
      this.viewport.setRings(null, 0);
      this.minimap.setGhosts([]);
      return;
    }
    const tool = TOOL_BY_ID.get(this.tool);
    const cellCenter = { x: Math.floor(c.cx) + 0.5, y: Math.floor(c.cy) + 0.5 };
    const pts = ghostPoints(this.symmetry, cellCenter.x, cellCenter.y, this.map);
    if (tool?.brush) {
      const color =
        this.tool === "lower"
          ? 0xff9a6a
          : this.tool === "raise"
            ? 0x9dffb0
            : this.tool === "bedrock" && this.brush.erase
              ? 0xff6a6a
              : 0xffffff;
      this.viewport.setRings(pts, this.brush.radius, color);
    } else if (this.tool === "object") this.viewport.setRings(pts, 1.5, 0xffd23a);
    else if (this.tool === "eyedropper") this.viewport.setRings(pts.slice(0, 1), 0, 0xffffff);
    else this.viewport.setRings(null, 0);
    this.minimap.setGhosts(pts);
  }

  private updateCursor(c: { cx: number; cy: number } | null): void {
    this.lastHover = c;
    if (c) {
      const x = Math.floor(c.cx);
      const y = Math.floor(c.cy);
      const i = y * this.map.width + x;
      this.cursor = { x, y, h: this.map.heights[i], terrain: this.map.terrain[i], flags: this.map.flags[i] };
    } else this.cursor = null;
    this.refreshCursorRings();
    this.emit("cursor");
  }

  private cellOf(c: { cx: number; cy: number }): CellPos {
    return {
      x: Math.max(0, Math.min(this.map.width - 1, Math.floor(c.cx))),
      y: Math.max(0, Math.min(this.map.height - 1, Math.floor(c.cy))),
    };
  }

  private stamp(at: CellPos): void {
    const s = this.stroke;
    if (!s) return;
    const changed = dispatchStamp(s.tool, this.map, at, this.brush, this.symmetry, mapBrushes, s.rec);
    if (!s.continuous) capStrokeDelta(this.map, s.rec, changed, s.tool, this.brush.strength);
    this.cellsEdited(changed);
  }

  private pointerDown(c: { cx: number; cy: number } | null, e: PointerEvent): void {
    this.updateCursor(c);
    if (!c) return;
    const p = this.cellOf(c);
    const m = this.map;
    switch (this.tool) {
      case "eyedropper": {
        const i = p.y * m.width + p.x;
        this.setBrush({ terrain: m.terrain[i] as TerrainType, flatHeight: m.heights[i] });
        toast(`Picked height ${m.heights[i]} · ${TERRAIN_ORDER.find((t) => t.type === m.terrain[i])?.label ?? "?"}`);
        this.setTool(this.prevTool === "eyedropper" ? "flatten" : this.prevTool);
        return;
      }
      case "object":
        this.placeObject(p);
        return;
      case "select": {
        const o = this.pickObject(c);
        this.select(o?.id ?? null);
        if (o) {
          this.move = {
            primary: o,
            partners: this.partnersOf(o),
            before: cloneObjects(m.objects),
            grab: { x: p.x - o.pos.x, y: p.y - o.pos.y },
            moved: false,
          };
        }
        return;
      }
      case "ramp":
        this.rampFrom = p;
        this.updateRampPreview(p);
        return;
      default:
        break;
    }
    if (!isStampTool(this.tool)) return;
    if (this.tool === "flatten") {
      this.brush.flatHeight = m.heights[p.y * m.width + p.x];
      this.emit("brush");
      if (e.altKey) {
        toast(`Flatten height = ${this.brush.flatHeight}`);
        return;
      }
    }
    if (this.tool === "bedrock") this.brush.erase = e.altKey;
    this.stroke = { tool: this.tool, rec: new StrokeRecorder(m), last: p, continuous: e.shiftKey };
    this.stamp(p);
  }

  private pointerMove(c: { cx: number; cy: number } | null, _e: PointerEvent): void {
    this.updateCursor(c);
    if (!c) return;
    const p = this.cellOf(c);
    if (this.stroke) {
      if (p.x === this.stroke.last.x && p.y === this.stroke.last.y) return;
      for (const q of strokePoints(this.stroke.last, p, this.brush.radius)) this.stamp(q);
      this.stroke.last = p;
      return;
    }
    if (this.rampFrom) {
      this.updateRampPreview(p);
      return;
    }
    const mv = this.move;
    if (mv) {
      const np = {
        x: Math.max(0, Math.min(this.map.width - 1, p.x - mv.grab.x)),
        y: Math.max(0, Math.min(this.map.height - 1, p.y - mv.grab.y)),
      };
      if (np.x === mv.primary.pos.x && np.y === mv.primary.pos.y) return;
      mv.moved = true;
      mv.primary.pos = np;
      for (const pt of mv.partners) pt.o.pos = imageCell(this.symmetry, pt.k, np, this.map);
      this.viewport.objectsChanged();
      this.viewport.setSelection(mv.primary);
      this.minimap.objectsChanged();
    }
  }

  private pointerUp(c: { cx: number; cy: number } | null, _e: PointerEvent): void {
    if (this.stroke) {
      const s = this.stroke;
      this.stroke = null;
      const diff = s.rec.finish();
      if (diff) {
        const label = TOOL_BY_ID.get(s.tool)?.label ?? s.tool;
        this.history.push({ label, cells: diff });
        this.emit("history");
      }
      this.validator.request(150);
      return;
    }
    if (this.rampFrom) {
      const from = this.rampFrom;
      this.rampFrom = null;
      this.viewport.setRampPreview(null);
      const to = c ? this.cellOf(c) : from;
      if (to.x === from.x && to.y === from.y) {
        toast("Ramp: drag from one height to another");
        return;
      }
      const rec = new StrokeRecorder(this.map);
      const changed = dispatchRamp(this.map, from, to, this.brush, this.symmetry, mapBrushes, rec);
      const diff = rec.finish();
      if (diff) {
        this.history.push({ label: "Ramp", cells: diff });
        this.emit("history");
      }
      this.cellsEdited(changed);
      return;
    }
    const mv = this.move;
    if (mv) {
      this.move = null;
      if (mv.moved) {
        this.history.push({
          label: `Move ${mv.primary.kind}`,
          objects: { before: mv.before, after: cloneObjects(this.map.objects) },
        });
        this.objectsEdited();
        this.emit("history");
      }
    }
  }

  private updateRampPreview(to: CellPos): void {
    const from = this.rampFrom;
    if (!from) return;
    const n = imageCount(this.symmetry);
    const lines = [];
    for (let k = 0; k < n; k++) {
      const a = imageCell(this.symmetry, k, from, this.map);
      const b = imageCell(this.symmetry, k, to, this.map);
      lines.push({ from: { x: a.x + 0.5, y: a.y + 0.5 }, to: { x: b.x + 0.5, y: b.y + 0.5 } });
    }
    this.viewport.setRampPreview(lines);
  }

  /** Esc: cancel the current stroke / ramp / move. Returns true if something was cancelled. */
  cancelInteraction(): boolean {
    if (!this.viewport) return false;
    if (this.stroke) {
      const reverted = this.stroke.rec.revert();
      this.stroke = null;
      this.cellsEdited(reverted);
      return true;
    }
    if (this.rampFrom) {
      this.rampFrom = null;
      this.viewport.setRampPreview(null);
      return true;
    }
    if (this.move) {
      this.map.objects = this.move.before;
      this.move = null;
      this.objectsEdited();
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- keyboard
  private onKey(e: KeyboardEvent): void {
    if (isTyping(e) || document.querySelector(".modal-back")) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (ctrl) {
      if (k === "z" && !e.shiftKey) this.undo();
      else if ((k === "z" && e.shiftKey) || k === "y") this.redo();
      else if (k === "s")
        void (e.shiftKey ? this.dialogs.saveAs() : this.fileName ? this.save() : this.dialogs.saveAs());
      else if (k === "o") this.dialogs.open();
      else if (k === "n") this.dialogs.newMap();
      else if (k === "e") this.dialogs.exportPng();
      else if (k === "enter") this.playtest();
      else return;
      e.preventDefault();
      return;
    }
    if (e.altKey && k !== "alt") return;
    if (e.key === "?" || e.key === "F1") {
      this.dialogs.help();
      e.preventDefault();
      return;
    }
    if (e.code === "BracketLeft" || e.code === "BracketRight") {
      const dir = e.code === "BracketRight" ? 1 : -1;
      if (e.shiftKey) this.setBrush({ strength: stepStrength(this.brush.strength, dir) });
      else this.setBrush({ radius: stepRadius(this.brush.radius, dir) });
      e.preventDefault();
      return;
    }
    if (/^[0-9]$/.test(e.key)) {
      const d = Number(e.key);
      if (this.tool === "paint") {
        const t = TERRAIN_ORDER[d - 1];
        if (t) this.setBrush({ terrain: t.type });
      } else if (this.tool === "object") {
        const pk = PLACE_KINDS[d === 0 ? 9 : d - 1];
        if (pk) {
          this.placeKind = pk.kind;
          this.emit("brush");
        }
      } else if (d >= 1 && d <= 7) this.setBrush({ strength: d });
      return;
    }
    if (e.key === "Escape") {
      if (!this.cancelInteraction()) this.select(null);
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      this.deleteSelected();
      e.preventDefault();
      return;
    }
    if (e.key === "Home") {
      this.viewport.frameMap();
      return;
    }
    if (e.shiftKey) return;
    const tool = TOOL_BY_KEY.get(k);
    if (tool) {
      this.setTool(tool);
      return;
    }
    if (k === "m") this.cycleSymmetry();
    else if (k === "g") this.setGrid(!this.grid);
    else if (k === "l") this.cycleOverlay();
  }
}

/** Initial document when nothing is restored: a generated 2-player canyon (falls back to flat). */
export function initialMap(): FaultlineMap {
  const meta = defaultMeta({ id: "new-canyon", name: "New canyon" });
  try {
    return generateMap({ seed: 1, width: 128, height: 128, biome: "canyon", players: 2, symmetry: "mirror-x", meta });
  } catch {
    return createMap(meta, 128, 128);
  }
}

export { cloneMap };
