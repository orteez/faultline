/** Modal dialogs: new map / generate, open (files + starter maps), save as, PNG export, help, crash restore. */
import { type Biome, MAP_CHUNK, MAP_MAX_SIZE, MAP_MIN_SIZE, type MapMeta, type Symmetry } from "@faultline/map";
import { defaultMeta, type Editor, kebab } from "../editor.ts";
import { type AutosaveRecord, markClean, readAutosave } from "../io/autosave.ts";
import { fetchStarterMap, listStarterMaps, openFile } from "../io/files.ts";
import { needsSquare, SYMMETRIES, SYMMETRY_LABEL } from "../tools/symmetry.ts";
import { SHORTCUTS } from "../tools/tools.ts";
import { confirmDialog, field, h, kbd, modal, select, toast } from "./dom.ts";
import { DISASTER_LABEL } from "./panels.ts";

const BIOMES: readonly { value: Biome; label: string }[] = [
  { value: "canyon", label: "Sunlit canyon" },
  { value: "crystal-marsh", label: "Crystal marsh (twilight)" },
  { value: "snow-ridge", label: "Snow ridge" },
  { value: "overgrown-city", label: "Overgrown city" },
];

/** Recommended sizes per mode (see README): 1v1 128–160, 2v2 192, 3v3 256. */
const SIZE_PRESETS: readonly { value: number; label: string }[] = [
  { value: 96, label: "96 (blitz / tutorial)" },
  { value: 128, label: "128 (1v1)" },
  { value: 160, label: "160 (1v1 large)" },
  { value: 192, label: "192 (2v2)" },
  { value: 256, label: "256 (3v3)" },
  { value: 320, label: "320" },
  { value: 384, label: "384" },
  { value: 512, label: "512 (max)" },
];

const DEFAULT_SIZE: Record<2 | 4 | 6, number> = { 2: 128, 4: 192, 6: 256 };
const DEFAULT_POOL: Record<Biome, MapMeta["disasterPool"]> = {
  canyon: ["flash_flood", "earthquake"],
  "crystal-marsh": ["flash_flood", "storm"],
  "snow-ridge": ["storm", "earthquake"],
  "overgrown-city": ["earthquake", "meteor_shower"],
};

/** Validates a map size (multiple of MAP_CHUNK within [MAP_MIN_SIZE, MAP_MAX_SIZE]). */
export function sizeError(w: number, h: number, sym: Symmetry): string | null {
  for (const n of [w, h]) {
    if (!Number.isInteger(n) || n < MAP_MIN_SIZE || n > MAP_MAX_SIZE || n % MAP_CHUNK !== 0) {
      return `Size must be a multiple of ${MAP_CHUNK} between ${MAP_MIN_SIZE} and ${MAP_MAX_SIZE}`;
    }
  }
  if (needsSquare(sym) && w !== h) return `${SYMMETRY_LABEL[sym]} needs a square map`;
  return null;
}

/** Asks before throwing away unsaved work (autosave still holds it until the next tick). */
export async function confirmDiscard(ed: Editor): Promise<boolean> {
  if (!ed.dirty) return true;
  return confirmDialog(
    "Unsaved changes",
    "The current map has unsaved changes. Discard them?",
    "Discard",
    "Keep editing",
  );
}

export function newMapDialog(ed: Editor): void {
  void (async () => {
    if (!(await confirmDiscard(ed))) return;
    const st = {
      name: "Untitled map",
      players: 2 as 2 | 4 | 6,
      biome: "canyon" as Biome,
      symmetry: "mirror-x" as Symmetry,
      width: 128,
      height: 128,
      generate: true,
      seed: (Math.random() * 0xffffff) | 0,
      roughness: 50,
      water: 50,
    };
    await modal<true>(
      "New map",
      (close) => {
        const err = h("p.bad");
        const num = (
          value: number,
          min: number,
          max: number,
          step: number,
          set: (v: number) => void,
        ): HTMLInputElement =>
          h("input", {
            type: "number",
            min: String(min),
            max: String(max),
            step: String(step),
            value: String(value),
            oninput: (e: Event) => {
              set(Number((e.target as HTMLInputElement).value));
              check();
            },
          });
        const wIn = num(st.width, MAP_MIN_SIZE, MAP_MAX_SIZE, MAP_CHUNK, (v) => {
          st.width = v;
        });
        const hIn = num(st.height, MAP_MIN_SIZE, MAP_MAX_SIZE, MAP_CHUNK, (v) => {
          st.height = v;
        });
        const setSize = (n: number): void => {
          st.width = n;
          st.height = n;
          wIn.value = String(n);
          hIn.value = String(n);
          check();
        };
        const seedIn = num(st.seed, 0, 0x7fffffff, 1, (v) => {
          st.seed = v | 0;
        });
        const genBox = h("div.gen");
        const check = (): boolean => {
          const e = sizeError(st.width, st.height, st.symmetry);
          err.textContent = e ?? "";
          genBox.style.display = st.generate ? "" : "none";
          return e === null;
        };
        const create = (): void => {
          if (!check()) return;
          const meta = defaultMeta({
            id: kebab(st.name),
            name: st.name,
            biome: st.biome,
            players: st.players,
            teams: 2,
            symmetry: st.symmetry,
            disasterPool: [...DEFAULT_POOL[st.biome]],
            tags: [],
          });
          try {
            ed.newMap({
              meta,
              width: st.width,
              height: st.height,
              generate: st.generate ? { seed: st.seed, roughness: st.roughness, water: st.water } : undefined,
            });
            close(true);
          } catch (e) {
            err.textContent = (e as Error).message;
          }
        };
        genBox.append(
          h(
            "div.row",
            null,
            field("Seed", seedIn),
            h(
              "button.small",
              {
                onclick: () => {
                  st.seed = (Math.random() * 0xffffff) | 0;
                  seedIn.value = String(st.seed);
                },
              },
              "🎲 Random",
            ),
          ),
          field(
            "Roughness",
            num(st.roughness, 0, 100, 5, (v) => {
              st.roughness = v;
            }),
            "0 = gentle plains · 100 = many cliffs",
          ),
          field(
            "Water",
            num(st.water, 0, 100, 5, (v) => {
              st.water = v;
            }),
            "0 = dry · 100 = flooded valleys",
          ),
        );
        const form = h(
          "div.form",
          {
            onkeydown: (e: KeyboardEvent) => {
              if (e.key === "Enter") create();
            },
          },
          field(
            "Name",
            h("input", {
              type: "text",
              value: st.name,
              oninput: (e: Event) => {
                st.name = (e.target as HTMLInputElement).value;
              },
            }),
          ),
          h(
            "div.row",
            null,
            field(
              "Players",
              select(
                [
                  { value: 2, label: "2 (1v1)" },
                  { value: 4, label: "4 (2v2)" },
                  { value: 6, label: "6 (3v3)" },
                ] as const,
                st.players,
                (v) => {
                  st.players = v;
                  setSize(DEFAULT_SIZE[v]);
                },
              ),
            ),
            field(
              "Biome",
              select(BIOMES, st.biome, (v) => {
                st.biome = v;
              }),
            ),
          ),
          field(
            "Symmetry",
            select(
              SYMMETRIES.map((s) => ({ value: s, label: SYMMETRY_LABEL[s] })),
              st.symmetry,
              (v) => {
                st.symmetry = v;
                check();
              },
            ),
            "Ranked maps must be symmetric. Edits mirror live.",
          ),
          h(
            "div.row",
            null,
            field("Size preset", select(SIZE_PRESETS, st.width, setSize)),
            field("Width", wIn),
            field("Height", hIn),
          ),
          h(
            "label.check",
            null,
            h("input", {
              type: "checkbox",
              checked: st.generate,
              onchange: (e: Event) => {
                st.generate = (e.target as HTMLInputElement).checked;
                check();
              },
            }),
            "Generate terrain, hubs, lanes and resources from a seed",
          ),
          genBox,
          err,
          h(
            "div.row.end",
            null,
            h("button", { onclick: () => close(null) }, "Cancel"),
            h("button.primary", { onclick: create }, st.generate ? "Generate" : "Create"),
          ),
        );
        check();
        return [form];
      },
      { wide: true },
    );
  })();
}

export function openDialog(ed: Editor): void {
  void (async () => {
    if (!(await confirmDiscard(ed))) return;
    const starters = await listStarterMaps();
    await modal<true>("Open map", (close) => {
      const fromFile = async (): Promise<void> => {
        const f = await openFile();
        if (!f) return;
        close(true);
        ed.openBytes(f.name, f.bytes, f.handle);
      };
      const list = h("ul.starters");
      for (const s of starters) {
        list.appendChild(
          h(
            "li",
            null,
            h(
              "button",
              {
                onclick: async () => {
                  try {
                    const m = await fetchStarterMap(s);
                    close(true);
                    // Starter maps are templates: no file handle, so Save asks for a new location.
                    ed.loadMap(m, null, null);
                    toast(`Loaded starter map ${s.name}`, "ok");
                  } catch (e) {
                    toast(`Could not load ${s.file}: ${(e as Error).message}`, "error", 6000);
                  }
                },
              },
              h("b", null, s.name),
              h("small.muted", null, ` ${s.file}`),
            ),
          ),
        );
      }
      return [
        h(
          "div.row",
          null,
          h("button.primary", { onclick: () => void fromFile() }, "Open .fmap / .json file…"),
          h("small.muted", null, "or drop a file anywhere on the window"),
        ),
        h("h3", null, "Starter maps"),
        starters.length
          ? list
          : h("p.muted", null, "No starter maps served at maps/ (run `pnpm --filter @faultline/map maps:build`)."),
      ];
    });
  })();
}

export function saveAsDialog(ed: Editor): void {
  void modal<true>("Save as", (close) => {
    const go = async (fmt: "fmap" | "json"): Promise<void> => {
      close(true);
      await ed.save(true, fmt);
    };
    return [
      h(
        "p.muted",
        null,
        ".fmap is the compact binary the game loads; .json is diffable in code review (same content, grids RLE-encoded per row).",
      ),
      h(
        "div.row.end",
        null,
        h("button", { onclick: () => void go("json") }, "Save .json"),
        h("button.primary", { onclick: () => void go("fmap") }, "Save .fmap"),
      ),
    ];
  });
}

export function exportDialog(ed: Editor): void {
  void modal<true>("Export PNG", (close) => {
    let px = 4;
    let withOverlay = false;
    return [
      field(
        "Pixels per cell",
        select(
          [
            { value: 1, label: "1 (thumbnail)" },
            { value: 2, label: "2" },
            { value: 4, label: "4" },
            { value: 8, label: "8 (poster)" },
          ] as const,
          px,
          (v) => {
            px = v;
          },
        ),
      ),
      h(
        "label.check",
        null,
        h("input", {
          type: "checkbox",
          onchange: (e: Event) => {
            withOverlay = (e.target as HTMLInputElement).checked;
          },
        }),
        `Include the current overlay (${ed.overlay})`,
      ),
      h(
        "div.row.end",
        null,
        h(
          "button",
          {
            onclick: () => {
              close(true);
              void ed.exportScreenshot();
            },
          },
          "3D view screenshot",
        ),
        h(
          "button.primary",
          {
            onclick: () => {
              close(true);
              void ed.exportPreview(px, withOverlay);
            },
          },
          "Top-down PNG",
        ),
      ),
    ];
  });
}

export function helpDialog(): void {
  if (document.querySelector(".modal-back")) return;
  void modal<true>(
    "Keyboard shortcuts",
    () => {
      const groups = new Map<string, typeof SHORTCUTS>();
      for (const s of SHORTCUTS) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
      const cols = h("div.help-grid");
      for (const [g, list] of groups) {
        cols.appendChild(
          h(
            "section",
            null,
            h("h3", null, g),
            h(
              "table",
              null,
              list.map((s) => h("tr", null, h("td", null, kbd(s.keys)), h("td", null, s.action))),
            ),
          ),
        );
      }
      return [
        cols,
        h(
          "p.muted",
          null,
          "Disasters: ",
          Object.values(DISASTER_LABEL).join(" · "),
          ". The level-design guide is in apps/editor/README.md.",
        ),
      ];
    },
    { wide: true },
  );
}

/** Offers to restore an autosave that holds unsaved work from a previous session. */
export async function offerRestore(ed: Editor): Promise<void> {
  let rec: AutosaveRecord | null = null;
  try {
    rec = await readAutosave();
  } catch {
    rec = null;
  }
  if (!rec?.dirty) return;
  const when = new Date(rec.savedAt).toLocaleString();
  const ok = await confirmDialog(
    "Restore unsaved work?",
    `"${rec.name}"${rec.fileName ? ` (${rec.fileName})` : ""} has unsaved changes autosaved at ${when}. Restore it?`,
    "Restore",
    "Discard",
  );
  if (ok) {
    ed.openBytes(rec.fileName ?? `${rec.name}.fmap`, rec.bytes, null);
    // The restored document is unsaved by definition.
    ed.markRestored();
  } else await markClean().catch(() => undefined);
}
