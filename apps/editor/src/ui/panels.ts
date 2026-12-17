/** Sidebars: tool palette + options (left), validation / map info / object inspector (right), top bar, status bar. */
import {
  CellFlag,
  type DisasterId,
  type MapIssue,
  type MapObject,
  type PropKind,
  RANKED_FAIRNESS,
  type Symmetry,
} from "@faultline/map";
import type { Editor } from "../editor.ts";
import { kebab } from "../editor.ts";
import { OVERLAYS, type OverlayMode } from "../render/overlays.ts";
import { slotColor } from "../render/palette.ts";
import { RADIUS_MAX, RADIUS_MIN, STRENGTH_MAX, STRENGTH_MIN } from "../tools/dispatch.ts";
import { needsSquare, SYMMETRIES, SYMMETRY_LABEL } from "../tools/symmetry.ts";
import { PLACE_KINDS, TERRAIN_ORDER, TOOLS } from "../tools/tools.ts";
import { clear, field, h, kbd, select } from "./dom.ts";

export const DISASTER_LABEL: Record<DisasterId, string> = {
  flash_flood: "Flash flood",
  earthquake: "Earthquake",
  volcano: "Volcano",
  meteor_shower: "Meteor shower",
  storm: "Storm (sand / blizzard)",
};
const DISASTER_IDS = Object.keys(DISASTER_LABEL) as DisasterId[];
const TERRAIN_SWATCH = ["#7cc24a", "#2f7d3a", "#2cc6e8", "#8a6a44", "#7a7e98", "#c17bff"];
const RANKED_MIN = RANKED_FAIRNESS;

const css = (c: number): string => `#${c.toString(16).padStart(6, "0")}`;

// ------------------------------------------------------------------ top bar
export function topBar(ed: Editor, version: string): HTMLElement {
  const title = h("span.doc-title");
  const symSel = h("select", { title: "Symmetry (M)", "aria-label": "Symmetry" });
  const ovSel = h("select", { title: "Overlay (L)", "aria-label": "Overlay" });
  const gridBtn = h("button.toggle", { title: "Grid (G)", onclick: () => ed.setGrid(!ed.grid) }, "Grid");
  const undoBtn = h("button.icon", { title: "Undo (Ctrl+Z)", onclick: () => ed.undo() }, "↶");
  const redoBtn = h("button.icon", { title: "Redo (Ctrl+Shift+Z)", onclick: () => ed.redo() }, "↷");
  for (const s of SYMMETRIES) symSel.appendChild(h("option", { value: s }, SYMMETRY_LABEL[s]));
  for (const o of OVERLAYS) ovSel.appendChild(h("option", { value: o.mode }, o.label));
  symSel.onchange = () => ed.setSymmetry(symSel.value as Symmetry);
  ovSel.onchange = () => ed.setOverlay(ovSel.value as OverlayMode);
  const sync = (): void => {
    const name = ed.map.meta.name || ed.map.meta.id;
    title.textContent = `${ed.dirty ? "● " : ""}${name}${ed.fileName ? `  —  ${ed.fileName}` : ""}`;
    document.title = `${ed.dirty ? "● " : ""}${name} — Faultline Map Builder`;
    symSel.value = ed.symmetry;
    ovSel.value = ed.overlay;
    gridBtn.classList.toggle("on", ed.grid);
    undoBtn.disabled = !ed.history.canUndo;
    redoBtn.disabled = !ed.history.canRedo;
    undoBtn.title = ed.history.undoLabel ? `Undo ${ed.history.undoLabel} (Ctrl+Z)` : "Undo (Ctrl+Z)";
    redoBtn.title = ed.history.redoLabel ? `Redo ${ed.history.redoLabel} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z)";
  };
  for (const ev of ["map", "meta", "history", "file", "view"] as const) ed.on(ev, sync);
  sync();
  const btn = (label: string, keys: string, f: () => void, cls = ""): HTMLElement =>
    h("button", { class: cls || undefined, title: keys ? `${label} (${keys})` : label, onclick: f }, label);
  return h(
    "header.topbar",
    null,
    h("div.brand", null, h("b", null, "FAULTLINE"), h("span", null, "Map Builder"), h("small", null, `v${version}`)),
    h(
      "nav.menu",
      null,
      btn("New", "Ctrl+N", () => ed.dialogs.newMap()),
      btn("Open", "Ctrl+O", () => ed.dialogs.open()),
      btn("Save", "Ctrl+S", () => void (ed.fileName ? ed.save() : ed.dialogs.saveAs())),
      btn("Save as", "Ctrl+Shift+S", () => ed.dialogs.saveAs()),
      btn("Export PNG", "Ctrl+E", () => ed.dialogs.exportPng()),
    ),
    h("div.sep"),
    undoBtn,
    redoBtn,
    h("div.sep"),
    h("label.inline", null, "Symmetry", symSel),
    h("label.inline", null, "Overlay", ovSel),
    gridBtn,
    h("div.grow", null, title),
    btn("▶ Playtest", "Ctrl+Enter", () => ed.playtest(), "primary"),
    h("button.icon", { title: "Shortcuts (?)", onclick: () => ed.dialogs.help() }, "?"),
  );
}

// ------------------------------------------------------------------ tool palette
export function toolPanel(ed: Editor): HTMLElement {
  const buttons = TOOLS.map((t) =>
    h(
      "button.tool",
      {
        title: `${t.label} (${t.key.toUpperCase()}) — ${t.help}`,
        onclick: () => ed.setTool(t.id),
        dataset: { tool: t.id },
      },
      h("span.ico", null, t.icon),
      h("span.lbl", null, t.label),
      kbd(t.key.toUpperCase()),
    ),
  );
  const opts = h("div.tool-opts");
  const renderOpts = (): void => {
    clear(opts);
    const tdef = TOOLS.find((t) => t.id === ed.tool);
    if (tdef) opts.appendChild(h("p.help", null, tdef.help));
    if (tdef?.brush) {
      opts.appendChild(
        slider(
          "Radius",
          ed.brush.radius,
          RADIUS_MIN,
          RADIUS_MAX,
          (v) => ed.setBrush({ radius: v }),
          "[ ]",
          (v) => `${v} (${v * 2 * 2 + 2} m)`,
        ),
      );
      if (ed.tool === "raise" || ed.tool === "lower" || ed.tool === "smooth")
        opts.appendChild(
          slider(
            ed.tool === "smooth" ? "Passes" : "Levels",
            ed.brush.strength,
            STRENGTH_MIN,
            STRENGTH_MAX,
            (v) => ed.setBrush({ strength: v }),
            "Shift+[ ]",
          ),
        );
    }
    if (ed.tool === "flatten")
      opts.appendChild(
        slider("Target height", ed.brush.flatHeight, 0, 7, (v) => ed.setBrush({ flatHeight: v }), "Alt+click samples"),
      );
    if (ed.tool === "paint" || ed.tool === "eyedropper") {
      const sw = h("div.swatches");
      for (const [i, t] of TERRAIN_ORDER.entries())
        sw.appendChild(
          h(
            "button.swatch",
            {
              class: ed.brush.terrain === t.type ? "on" : undefined,
              title: `${t.label} (${i + 1})`,
              onclick: () => ed.setBrush({ terrain: t.type }),
            },
            h("i", { style: `background:${TERRAIN_SWATCH[i]}` }),
            h("span", null, t.label),
            kbd(String(i + 1)),
          ),
        );
      opts.appendChild(sw);
      opts.appendChild(
        h(
          "p.note",
          null,
          "Grass normal · Forest blocks sight, 25% cover · Water slows 40% · Mud slows 25% · Bedrock can't be changed · Crystal blocks, drops Supply.",
        ),
      );
    }
    if (ed.tool === "bedrock") {
      opts.appendChild(
        h(
          "label.check",
          null,
          h("input", {
            type: "checkbox",
            checked: ed.brush.erase,
            onchange: (e: Event) => ed.setBrush({ erase: (e.target as HTMLInputElement).checked }),
          }),
          "Erase (or hold Alt)",
        ),
      );
      opts.appendChild(
        h(
          "p.note",
          null,
          "Paint an unbroken bedrock lane hub → hub: the validator requires one, and it guarantees a path no terraform can cut.",
        ),
      );
    }
    if (ed.tool === "ramp")
      opts.appendChild(h("p.note", null, "Ramp cells allow 2-level steps (cliffs allow 1). Width = radius."));
    if (ed.tool === "object") {
      const list = h("div.kinds");
      for (const [i, p] of PLACE_KINDS.entries())
        list.appendChild(
          h(
            "button.kind",
            {
              class: ed.placeKind === p.kind ? "on" : undefined,
              onclick: () => {
                ed.placeKind = p.kind;
                ed.emit("brush");
              },
            },
            p.label,
            i < 10 ? kbd(String((i + 1) % 10)) : null,
          ),
        );
      opts.appendChild(list);
      opts.appendChild(
        h(
          "p.note",
          null,
          "Mirrored copies are placed automatically for the current symmetry, with hub slots remapped.",
        ),
      );
    }
    if (ed.tool === "select")
      opts.appendChild(
        h("p.note", null, "Drag to move (mirrored partners follow). Del deletes. Edit fields in the Object tab."),
      );
  };
  const sync = (): void => {
    for (const b of buttons) b.classList.toggle("on", b.dataset.tool === ed.tool);
    renderOpts();
  };
  ed.on("tool", sync);
  ed.on("brush", sync);
  sync();
  return h("aside.left", null, h("div.tools", null, buttons), opts);
}

function slider(
  label: string,
  value: number,
  min: number,
  max: number,
  onchange: (v: number) => void,
  hint = "",
  fmt: (v: number) => string = String,
): HTMLElement {
  const out = h("output", null, fmt(value));
  const input = h("input", {
    type: "range",
    min: String(min),
    max: String(max),
    step: "1",
    value: String(value),
    oninput: () => {
      out.textContent = fmt(Number(input.value));
      onchange(Number(input.value));
    },
  });
  return h("label.slider", null, h("span", null, label, hint ? h("small", null, ` ${hint}`) : null), input, out);
}

// ------------------------------------------------------------------ right panel (tabs)
export function rightPanel(ed: Editor): HTMLElement {
  const tabs = ["Validate", "Map", "Object"] as const;
  type Tab = (typeof tabs)[number];
  let current: Tab = "Validate";
  const body = h("div.tab-body");
  const bar = h("div.tabs", { role: "tablist" });
  const views: Record<Tab, () => HTMLElement> = {
    Validate: () => validationView(ed),
    Map: () => metaView(ed),
    Object: () => objectView(ed),
  };
  const show = (t: Tab): void => {
    current = t;
    for (const b of Array.from(bar.children)) b.classList.toggle("on", (b as HTMLElement).dataset.tab === t);
    clear(body);
    body.appendChild(views[t]());
  };
  for (const t of tabs) bar.appendChild(h("button", { role: "tab", dataset: { tab: t }, onclick: () => show(t) }, t));
  ed.on("validation", () => current === "Validate" && show("Validate"));
  ed.on("map", () => show(current));
  ed.on("meta", () => current === "Map" && !body.contains(document.activeElement) && show("Map"));
  ed.on("selection", () => {
    if (ed.selectedId && current !== "Object") show("Object");
    else if (current === "Object") show("Object");
  });
  ed.on("objects", () => current === "Object" && !body.contains(document.activeElement) && show("Object"));
  show("Validate");
  return h("aside.right", null, bar, body);
}

function validationView(ed: Editor): HTMLElement {
  const r = ed.validation;
  if (!r) return h("div.pad", null, h("p.muted", null, "Validating…"));
  const errors = r.issues.filter((i) => i.severity === "error");
  const warns = r.issues.filter((i) => i.severity === "warning");
  const wrap = h("div.pad");
  wrap.appendChild(
    h(
      "div.summary",
      null,
      h(
        "span",
        { class: errors.length ? "bad" : "good" },
        errors.length ? `${errors.length} error${errors.length > 1 ? "s" : ""}` : "✓ No errors",
      ),
      h("span", { class: warns.length ? "warn" : "muted" }, `${warns.length} warning${warns.length === 1 ? "" : "s"}`),
      h("small.muted", null, `${r.ms.toFixed(0)} ms · worker`),
    ),
  );
  if (r.error) wrap.appendChild(h("p.bad", null, r.error));
  // Fairness
  const f = r.fairness;
  if (f) {
    const pct = Math.round(f.score * 100);
    const ok = f.score >= RANKED_MIN;
    wrap.appendChild(
      h(
        "div.fair",
        null,
        h(
          "div.fair-head",
          null,
          h("b", null, "Fairness"),
          h("span", { class: ok ? "good" : "bad" }, `${pct}%`),
          h("small.muted", null, "ranked ≥ 95%"),
        ),
        h(
          "div.meter",
          { title: `score ${f.score.toFixed(3)}` },
          h("i", { style: `width:${pct}%`, class: ok ? "good" : "bad" }),
          h("b.mark", { style: `left:${RANKED_MIN * 100}%` }),
        ),
      ),
    );
    const metrics: { key: keyof (typeof f.perSlot)[number]; label: string; lowerBetter?: boolean }[] = [
      { key: "pathToEnemy", label: "Path to enemy", lowerBetter: true },
      { key: "nearbySupply", label: "Supply ≤ 40" },
      { key: "nearbyHighGround", label: "High ground" },
      { key: "expansionsWithin60", label: "Expansions ≤ 60" },
    ];
    const table = h(
      "table.slots",
      null,
      h(
        "tr",
        null,
        h("th", null, "Slot"),
        metrics.map((m) => h("th", null, m.label)),
      ),
    );
    for (const s of f.perSlot) {
      table.appendChild(
        h(
          "tr",
          null,
          h("td", null, h("i.dot", { style: `background:${css(slotColor(s.slot))}` }), String(s.slot + 1)),
          metrics.map((m) => {
            const vals = f.perSlot.map((p) => Number(p[m.key]));
            const max = Math.max(1, ...vals);
            const min = Math.min(...vals);
            const v = Number(s[m.key]);
            const even = max === min;
            return h(
              "td",
              { title: `${m.label}: ${v}` },
              h(
                "div.cellbar",
                null,
                h("i", { class: even ? "good" : "warn", style: `width:${Math.round((v / max) * 100)}%` }),
              ),
              h("small", null, String(v)),
            );
          }),
        ),
      );
    }
    wrap.appendChild(table);
  }
  const list = h("ul.issues");
  const item = (i: MapIssue): HTMLElement =>
    h(
      "li",
      {
        class: i.severity,
        title: i.at ? "Click to jump" : undefined,
        onclick: () => {
          const o = i.objectId ? ed.map.objects.find((x) => x.id === i.objectId) : undefined;
          const at = i.at ?? o?.pos;
          if (o) ed.select(o.id);
          if (at) ed.viewport.focusCell(at, Math.min(ed.viewport.cam.dist, 140));
        },
      },
      h("span.sev", null, i.severity === "error" ? "✖" : "⚠"),
      h("div", null, h("code", null, i.code), h("p", null, i.message)),
      i.at ? h("small.at", null, `${i.at.x},${i.at.y}`) : null,
    );
  for (const i of errors) list.appendChild(item(i));
  for (const i of warns) list.appendChild(item(i));
  wrap.appendChild(list);
  wrap.appendChild(h("button", { onclick: () => ed.validator.request(0) }, "Revalidate now"));
  return wrap;
}

function metaView(ed: Editor): HTMLElement {
  const m = ed.map.meta;
  const set = (patch: Partial<typeof m>, label: string): void => ed.setMeta({ ...ed.map.meta, ...patch }, label);
  const text = (value: string, onchange: (v: string) => void, multiline = false): HTMLElement =>
    multiline
      ? h("textarea", { rows: 3, onchange: (e: Event) => onchange((e.target as HTMLTextAreaElement).value) }, value)
      : h("input", { type: "text", value, onchange: (e: Event) => onchange((e.target as HTMLInputElement).value) });
  const pool = h("div.checks");
  for (const d of DISASTER_IDS) {
    pool.appendChild(
      h(
        "label.check",
        null,
        h("input", {
          type: "checkbox",
          checked: m.disasterPool.includes(d),
          onchange: (e: Event) => {
            const on = (e.target as HTMLInputElement).checked;
            const next = on ? [...ed.map.meta.disasterPool, d] : ed.map.meta.disasterPool.filter((x) => x !== d);
            set({ disasterPool: DISASTER_IDS.filter((x) => next.includes(x)) }, "Disaster pool");
          },
        }),
        DISASTER_LABEL[d],
      ),
    );
  }
  const symWarn =
    needsSquare(m.symmetry) && ed.map.width !== ed.map.height
      ? h("p.bad", null, `${m.symmetry} needs a square map`)
      : null;
  return h(
    "div.pad.form",
    null,
    field(
      "Name",
      text(m.name, (v) => set({ name: v }, "Rename")),
    ),
    field(
      "Id",
      text(m.id, (v) => set({ id: kebab(v) }, "Change id")),
      "kebab-case, unique; also the file name and ?map=<id>",
    ),
    h("button.small", { onclick: () => set({ id: kebab(ed.map.meta.name) }, "Id from name") }, "Id from name"),
    field(
      "Author",
      text(m.author, (v) => set({ author: v }, "Author")),
    ),
    field(
      "Description",
      text(m.description, (v) => set({ description: v }, "Description"), true),
    ),
    h(
      "div.row",
      null,
      field(
        "Biome",
        select(
          [
            { value: "canyon", label: "Sunlit canyon" },
            { value: "crystal-marsh", label: "Crystal marsh" },
            { value: "snow-ridge", label: "Snow ridge" },
            { value: "overgrown-city", label: "Overgrown city" },
          ] as const,
          m.biome,
          (v) => set({ biome: v }, "Biome"),
        ),
      ),
      field(
        "Players",
        select(
          [
            { value: 2, label: "2 (1v1)" },
            { value: 4, label: "4 (2v2)" },
            { value: 6, label: "6 (3v3)" },
          ] as const,
          m.players,
          (v) => set({ players: v }, "Players"),
        ),
      ),
      field(
        "Teams",
        h("input", {
          type: "number",
          min: "1",
          max: "6",
          value: String(m.teams),
          onchange: (e: Event) =>
            set({ teams: Math.max(1, Math.min(6, Number((e.target as HTMLInputElement).value) | 0)) }, "Teams"),
        }),
      ),
    ),
    field(
      "Symmetry",
      select(
        SYMMETRIES.map((s) => ({ value: s, label: SYMMETRY_LABEL[s] })),
        m.symmetry,
        (v) => ed.setSymmetry(v),
      ),
    ),
    symWarn,
    h(
      "button.small",
      {
        title: "Copy the source half/quadrant (left, top, or top-left) onto its images",
        onclick: () => ed.applySymmetryNow(),
      },
      "Apply symmetry to whole map",
    ),
    h("fieldset", null, h("legend", null, "Disaster pool"), pool),
    field(
      "Tags",
      text(m.tags.join(", "), (v) =>
        set(
          {
            tags: v
              .split(",")
              .map((t) => t.trim().toLowerCase())
              .filter(Boolean),
          },
          "Tags",
        ),
      ),
      'comma separated: "ranked", "blitz", "tutorial"…',
    ),
    h(
      "p.muted",
      null,
      `${ed.map.width} × ${ed.map.height} cells (${ed.map.width * 2} × ${ed.map.height * 2} m) · ${ed.map.objects.length} objects · FMAP v${ed.map.format}`,
    ),
  );
}

function objectView(ed: Editor): HTMLElement {
  const o = ed.selected;
  if (!o) {
    const counts = new Map<string, number>();
    for (const x of ed.map.objects) counts.set(x.kind, (counts.get(x.kind) ?? 0) + 1);
    return h(
      "div.pad",
      null,
      h("p.muted", null, "Nothing selected. Use Select (V) and click an object, or Place (O)."),
      h(
        "ul.counts",
        null,
        [...counts].map(([k, n]) => h("li", null, h("span", null, k), h("b", null, String(n)))),
      ),
    );
  }
  const num = (
    label: string,
    value: number,
    min: number,
    max: number,
    apply: (v: number) => Partial<MapObject>,
  ): HTMLElement =>
    field(
      label,
      h("input", {
        type: "number",
        min: String(min),
        max: String(max),
        value: String(value),
        onchange: (e: Event) => {
          const v = Math.max(min, Math.min(max, Math.round(Number((e.target as HTMLInputElement).value))));
          ed.updateSelected(apply(v), `Edit ${label.toLowerCase()}`);
        },
      }),
    );
  const partners = ed.partnersOf(o);
  const rows: (HTMLElement | null)[] = [
    h("p", null, h("b", null, o.kind), h("code", null, ` ${o.id}`)),
    h(
      "p.muted",
      null,
      `at ${o.pos.x}, ${o.pos.y}${partners.length ? ` · ${partners.length} mirrored partner(s) follow edits` : ""}`,
    ),
  ];
  switch (o.kind) {
    case "startHub":
      rows.push(num("Slot (0-based)", o.slot, 0, ed.map.meta.players - 1, (v) => ({ slot: v })));
      rows.push(num("Team", o.team, 0, Math.max(0, ed.map.meta.teams - 1), (v) => ({ team: v })));
      break;
    case "resourceNode":
      rows.push(num("Supply", o.supply, 1, 100000, (v) => ({ supply: v })));
      break;
    case "controlPoint":
      rows.push(num("Radius (cells)", o.radius, 1, 32, (v) => ({ radius: v })));
      break;
    case "prop": {
      rows.push(
        field(
          "Prop",
          select(
            (["rock", "tree", "bridge", "ruin", "wall", "crystal_rock"] as PropKind[]).map((p) => ({
              value: p,
              label: p,
            })),
            o.prop,
            (v) => ed.updateSelected({ prop: v } as Partial<MapObject>, "Change prop"),
          ),
        ),
      );
      rows.push(num("HP", o.hp, 0, 100000, (v) => ({ hp: v })));
      rows.push(num("Drops supply", o.dropsSupply ?? 0, 0, 10000, (v) => ({ dropsSupply: v })));
      rows.push(num("Rotation (×90°)", o.rotation ?? 0, 0, 3, (v) => ({ rotation: v as 0 | 1 | 2 | 3 })));
      break;
    }
    case "disasterZone": {
      rows.push(num("Radius (cells)", o.radius, 1, 128, (v) => ({ radius: v })));
      const box = h("div.checks");
      for (const d of DISASTER_IDS) {
        box.appendChild(
          h(
            "label.check",
            { class: ed.map.meta.disasterPool.includes(d) ? undefined : "muted" },
            h("input", {
              type: "checkbox",
              checked: o.disasters.includes(d),
              onchange: (e: Event) => {
                const on = (e.target as HTMLInputElement).checked;
                const next = on ? [...o.disasters, d] : o.disasters.filter((x) => x !== d);
                ed.updateSelected(
                  { disasters: DISASTER_IDS.filter((x) => next.includes(x)) } as Partial<MapObject>,
                  "Zone disasters",
                );
              },
            }),
            DISASTER_LABEL[d],
          ),
        );
      }
      rows.push(h("fieldset", null, h("legend", null, "Disasters"), box));
      break;
    }
    default:
      break;
  }
  rows.push(
    h(
      "div.row",
      null,
      h("button", { onclick: () => ed.viewport.focusCell(o.pos) }, "Focus"),
      h("button.danger", { onclick: () => ed.deleteSelected() }, "Delete (Del)"),
    ),
  );
  return h("div.pad.form", null, rows);
}

// ------------------------------------------------------------------ status bar
const TERRAIN_NAME = ["Grass", "Forest", "Water", "Mud", "Bedrock", "Crystal"];

export function statusBar(ed: Editor): HTMLElement {
  const cur = h("span.cur");
  const tool = h("span");
  const hist = h("span.muted");
  const save = h("span.muted");
  const perf = h("span.muted");
  const syncCursor = (): void => {
    const c = ed.cursor;
    if (!c) {
      cur.textContent = "—";
      return;
    }
    const flags = [c.flags & CellFlag.Bedrock ? "bedrock" : "", c.flags & CellFlag.Ramp ? "ramp" : ""]
      .filter(Boolean)
      .join(" ");
    cur.textContent = `${c.x}, ${c.y} · h${c.h} · ${TERRAIN_NAME[c.terrain] ?? c.terrain}${flags ? ` · ${flags}` : ""}`;
  };
  const syncTool = (): void => {
    const t = TOOLS.find((x) => x.id === ed.tool);
    tool.textContent = `${t?.label ?? ed.tool} · r${ed.brush.radius} · s${ed.brush.strength} · ${ed.symmetry}`;
  };
  const syncHist = (): void => {
    hist.textContent = `${ed.history.depth} undo · ${(ed.history.usedBytes / 1048576).toFixed(1)} MB`;
  };
  const syncSave = (): void => {
    save.textContent = ed.dirty ? "unsaved changes · autosave every 10 s" : "saved";
  };
  ed.on("cursor", syncCursor);
  for (const ev of ["tool", "brush", "meta", "map"] as const) ed.on(ev, syncTool);
  ed.on("history", syncHist);
  ed.on("map", syncHist);
  for (const ev of ["history", "file", "map"] as const) ed.on(ev, syncSave);
  setInterval(() => {
    if (ed.viewport)
      perf.textContent = `${ed.viewport.backend} · ${ed.viewport.fps ? `${ed.viewport.fps} fps` : "idle"}${ed.viewport.terrain.pending ? ` · meshing ${ed.viewport.terrain.pending}` : ""}`;
  }, 500);
  syncCursor();
  syncTool();
  syncHist();
  syncSave();
  return h("footer.status", null, cur, tool, h("div.grow"), hist, save, perf);
}
