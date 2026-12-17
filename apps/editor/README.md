# @faultline/editor — Faultline Map Builder

Browser level editor for FMAP v1 maps (`@faultline/map`). Vite + TypeScript + three.js (WebGPU, WebGL2
fallback), no UI framework. Dark, compact, keyboard-first.

```sh
pnpm --filter @faultline/editor dev      # http://localhost:5174  (?webgl forces WebGL2, ?map=sunlit-canyon opens a starter)
pnpm --filter @faultline/editor test     # undo stack, symmetry math, tool → brush dispatch
pnpm --filter @faultline/editor build    # dist/ (includes maps/ copied from the repo root)
```

The starter maps in the repo-root `maps/` are served at `/maps` in dev and copied to `dist/maps` on build
(`vite.config.ts`). Rebuild them with `pnpm --filter @faultline/map maps:build`.

## Layout

| Area   | What it does                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Left   | Tools (hotkeys), brush radius / strength / terrain / object kind                                                                                 |
| Centre | 3D chunked heightfield (cliff strata, biome palette, grid), brush ring + ghost rings for each symmetric image, clickable minimap                 |
| Right  | **Validate** (issues, click to jump; fairness meter + per-slot table), **Map** (metadata, disaster pool, tags, symmetry), **Object** (inspector) |
| Status | cursor cell / height / terrain / flags, tool state, undo memory, save state, renderer + fps                                                      |

Press <kbd>?</kbd> in the editor for the full shortcut list. The essentials:

| Key   | Tool                                                             | Key                      | Action                                |
| ----- | ---------------------------------------------------------------- | ------------------------ | ------------------------------------- |
| Q / E | Raise / Lower                                                    | `[` `]`                  | Brush radius (Shift: strength)        |
| F     | Flatten (samples height at stroke start; Alt+click samples only) | 1–6                      | Terrain (Paint) · object kind (Place) |
| S     | Smooth                                                           | M                        | Cycle symmetry                        |
| R     | Ramp (drag low → high)                                           | L                        | Cycle overlay                         |
| T     | Paint terrain                                                    | G                        | Grid                                  |
| B     | Bedrock lane (Alt erases)                                        | Ctrl+Z / Ctrl+Shift+Z    | Undo / redo (one step per stroke)     |
| O     | Place object                                                     | Ctrl+S / Ctrl+O / Ctrl+N | Save / open / new                     |
| V     | Select / move / Del                                              | Ctrl+E                   | Export PNG                            |
| I     | Eyedropper                                                       | Ctrl+Enter               | Playtest                              |

Camera: RMB or Alt+Shift+LMB orbits, MMB or Space+LMB pans, wheel zooms, arrows / W A D pan (S is Smooth), Home frames the map.

## Level-design guide

### Fairness rules, ranked by importance

The validator (`validateMap`, run in a worker ~0.4 s after each edit) reports **errors** (block "ranked"
and publishing) and **warnings**. Fix them in this order:

1. **Every hub reaches an enemy hub on foot** (`HUB_UNREACHABLE`). The passability rule is the sim's: a
   step between neighbours is legal if the height differs by ≤ 1, or by 2 when either cell is a Ramp;
   Crystal blocks. Use the _Hub connectivity_ and _Passability_ overlays (L).
2. **An unbroken bedrock lane from every hub to an enemy hub** (`BEDROCK_LANE_MISSING`). See below.
3. **One start hub per slot, teams balanced** (`HUB_MISSING`, `HUB_DUPLICATE_SLOT`, `TEAMS_UNBALANCED`).
4. **Declared symmetry actually holds** (`SYMMETRY_CELL_MISMATCH`, `SYMMETRY_OBJECT_MISMATCH`). Edit with
   the symmetry mode on and everything mirrors live; "Apply symmetry to whole map" (Map tab) copies the
   source half (left / top / top-left quadrant) onto the rest in one undo step.
5. **Fairness score ≥ 0.95 for ranked** (`FAIRNESS_LOW`). The score compares teams metric by metric:
   path to the nearest enemy hub (40 %), Supply within 40 path cells (30 %), expansions within 60 path
   cells (20 %), high ground within 24 cells of the hub (10 %). The per-slot table shows which metric
   is uneven (amber bar).
6. **Hub pads flat and dry** (radius 5 cells, `HUB_PAD_UNEVEN`), objects not on water or blocked cells,
   every expansion / node / control point reachable.
7. **Disasters stay ≥ 20 m (10 cells) from main hubs** (`DISASTER_ZONE_NEAR_HUB`) and only use disasters
   in the map's pool. The _Disaster zones_ overlay shows zones and the exclusion rings.
8. **Five control points** for the default "hold 3 of 5" mode (warning only — other modes differ).

Also keep in mind (not validated): players can't terraform within 15 m (7.5 cells) of an enemy hub or
anchor turret — the _Build / anchor zones_ overlay shows those discs. Don't rely on terrain inside them
changing; do design the ring just outside them, where most terraform fights happen.

### Bedrock lanes

Bedrock cells can never be terraformed in a match, so a bedrock lane is the guarantee that a main route
survives every flood, quake and player edit. Paint them with **B** (the Bedrock _flag_, separate from the
Bedrock _terrain type_, which is only a look):

- Start inside the hub's pad (within 8 cells of the hub) and end within 8 cells of an enemy hub.
- The lane must itself be walkable: no 2-level steps unless the cells are ramps, no Crystal. Flatten
  first (F), then paint the flag with a radius of 1–2 (a 3–5 cell wide lane).
- One lane per pair of opposing hubs is required; two (a main and a flank) play better. Keep lanes off
  the shortest path if you want terraforming to matter on it.
- Mirror lanes with symmetry on, so both sides get the same guaranteed route.

### Recommended sizes per mode

| Mode             | Players | Size (cells)          | Notes                                                       |
| ---------------- | ------- | --------------------- | ----------------------------------------------------------- |
| Tutorial / blitz | 2       | 96 × 96               | first fight in < 60 s                                       |
| 1v1              | 2       | 128 × 128 – 160 × 128 | ~80–110 cells hub-to-hub path; `mirror-x` or `rot-180`      |
| 2v2              | 4       | 192 × 192             | `rot-180` or `mirror-x`; teammates share a side             |
| 3v3              | 6       | 256 × 256             | `mirror-x` / `rot-180`; mind the middle vs. flank positions |

1 cell = 2 m. Sizes must be multiples of 16 (chunk) between 64 and 512; `mirror-diag` and `rot-90` need a
square map. Larger maps cost load time and pathfinding — stay at the low end unless the mode needs it.

### Workflow tips

- **Generate** (New map → Generate) gives a playable, symmetric, valid base for the chosen biome; sculpt from there.
- Sculpt one half with symmetry on; ghost rings show where the mirrored stamps land.
- Raise/Lower move a cell at most _strength_ levels per stroke (hold Shift to keep stacking).
- Ramps: drag from the low cell to the high one; a ramp allows 2-level steps, so a 4-level rise needs a long ramp.
- Esc cancels the current stroke / ramp / move.

## Files

- **.fmap** — compact deterministic binary that the game loads. **.json** — same content, diffable.
- Open/save use the File System Access API when available (Save writes back to the same file), else
  upload/download. Drop a file anywhere on the window to open it.
- **Autosave**: every 10 s to IndexedDB while there are unsaved changes; after a crash or closed tab the
  editor offers to restore it on the next start.
- **Export PNG**: top-down preview (1–8 px per cell, optional overlay) or a screenshot of the 3D view.

## Playtest handoff (editor → client)

The Playtest button (Ctrl+Enter):

1. writes the map's JSON form (`mapToJSON(map)`, readable with `mapFromJSON`) to
   `sessionStorage["faultline:playtest-map"]` (and the same key in `localStorage`, for tabs that do not
   inherit session storage);
2. opens the client at `<clientUrl>?map=playtest` in a window named `faultline-playtest`.
   `clientUrl` is `VITE_CLIENT_URL` if set, `http://<host>:5173/` when the editor runs on the dev port
   5174, else `../` relative to the editor (editor deployed at `/editor/`, client at `/`).

The client, on `?map=playtest`, should read `sessionStorage` then `localStorage` (and remove the
`localStorage` copy). Storage is per-origin, so when editor and client run on different origins (dev:
5174 vs 5173) the client posts `{ type: "faultline:playtest-ready" }` to `window.opener` and the editor
answers `{ type: "faultline:playtest-map", json }` (listener stays up for 2 minutes). Constants live in
`src/io/playtest.ts`.

## Code map

```
src/main.ts                 bootstrap: shell UI first, lazy-loads three + viewport
src/editor.ts               controller: document, tools, strokes, objects, undo, save/autosave
src/state/history.ts        changed-cell diffs per stroke, budgeted undo stack (pure)
src/tools/                  tool catalogue + shortcuts, symmetry math, tool → brush dispatch (pure)
src/render/                 three viewport + chunked terrain (only dirty chunks re-mesh), palette, overlays, 2D top-down
src/validation/             validateMap + fairness in a Web Worker (debounced, newest wins)
src/io/                     .fmap/.json files, IndexedDB autosave, playtest handoff
src/ui/                     panels, dialogs, minimap, DOM helpers
```
