/**
 * Faultline Map Builder bootstrap. The UI shell (panels, dialogs, validation worker) comes up immediately;
 * three.js and the 3D viewport are lazy-loaded (WebGPURenderer, WebGL2 fallback — same pattern as apps/client).
 *
 * URL parameters: ?map=<starter file or id> opens a starter map from /maps, ?webgl forces the WebGL2 backend.
 */
import "./styles.css";
import type { FaultlineMap } from "@faultline/map";
import { Editor, initialMap } from "./editor.ts";
import { fetchStarterMap, listStarterMaps, readDroppedFile } from "./io/files.ts";
import type { Viewport } from "./render/viewport.ts";
import {
  confirmDiscard,
  exportDialog,
  helpDialog,
  newMapDialog,
  offerRestore,
  openDialog,
  saveAsDialog,
} from "./ui/dialogs.ts";
import { h, toast } from "./ui/dom.ts";
import { Minimap } from "./ui/minimap.ts";
import { rightPanel, statusBar, toolPanel, topBar } from "./ui/panels.ts";
import { Validator } from "./validation/client.ts";

declare const __EDITOR_VERSION__: string;
const VERSION = typeof __EDITOR_VERSION__ === "string" ? __EDITOR_VERSION__ : "dev";
const AUTOSAVE_MS = 10_000;

async function startingMap(): Promise<FaultlineMap> {
  const want = new URLSearchParams(location.search).get("map");
  if (want) {
    const entries = await listStarterMaps();
    const e =
      entries.find((x) => x.file === want || x.name === want || x.file.replace(/\.(fmap|json)$/, "") === want) ??
      (/\.(fmap|json)$/.test(want) ? { file: want, name: want } : undefined);
    if (e) {
      try {
        return await fetchStarterMap(e);
      } catch (err) {
        toast(`Could not load ${want}: ${(err as Error).message}`, "error", 6000);
      }
    } else toast(`No starter map "${want}"`, "warn");
  }
  return initialMap();
}

async function boot(): Promise<void> {
  const root = document.getElementById("app") ?? document.body;
  const ed = new Editor(await startingMap());
  ed.dialogs = {
    newMap: () => newMapDialog(ed),
    open: () => openDialog(ed),
    saveAs: () => saveAsDialog(ed),
    exportPng: () => exportDialog(ed),
    help: () => helpDialog(),
  };

  const canvas = h("canvas.viewport-canvas", { tabindex: "0", "aria-label": "3D map viewport" });
  const loading = h("div.loading", null, "Loading renderer…");
  const minimap = new Minimap((x, y) => ed.viewport?.focusCell({ x, y }));
  const center = h("main.center", null, canvas, loading, minimap.el);
  root.append(topBar(ed, VERSION), toolPanel(ed), center, rightPanel(ed), statusBar(ed));

  const validator = new Validator(
    () => ed.map,
    (r) => ed.setValidation(r),
  );

  let ViewportCtor: typeof import("./render/viewport.ts").Viewport;
  try {
    ({ Viewport: ViewportCtor } = await import("./render/viewport.ts"));
  } catch (e) {
    loading.textContent = `Failed to load the renderer: ${(e as Error).message}`;
    loading.classList.add("bad");
    return;
  }
  let viewport: Viewport;
  try {
    viewport = await ViewportCtor.create(canvas);
  } catch (e) {
    loading.textContent = `Neither WebGPU nor WebGL2 is available: ${(e as Error).message}`;
    loading.classList.add("bad");
    return;
  }
  loading.remove();
  ed.attach(viewport, minimap, validator);
  canvas.focus();

  // Drag-and-drop a .fmap / .json anywhere.
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) {
      e.preventDefault();
      document.body.classList.add("dropping");
    }
  });
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null) document.body.classList.remove("dropping");
  });
  window.addEventListener("drop", (e) => {
    document.body.classList.remove("dropping");
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    void (async () => {
      if (!(await confirmDiscard(ed))) return;
      const opened = await readDroppedFile(f);
      ed.openBytes(opened.name, opened.bytes, null);
    })();
  });

  // Autosave + crash restore.
  await offerRestore(ed);
  setInterval(() => void ed.autosaveTick(), AUTOSAVE_MS);
  window.addEventListener("beforeunload", (e) => {
    if (!ed.dirty) return;
    void ed.autosaveTick();
    e.preventDefault();
  });
  if (!localStorage.getItem("faultline:editor-seen-help")) {
    localStorage.setItem("faultline:editor-seen-help", "1");
    toast("Press ? for keyboard shortcuts", "info", 5000);
  }
}

void boot();
