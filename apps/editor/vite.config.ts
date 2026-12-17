import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Repo-root maps/ directory (starter maps written by the content pipeline). */
const MAPS_DIR = resolve(import.meta.dirname, "../../maps");
const PKG = JSON.parse(readFileSync(resolve(import.meta.dirname, "package.json"), "utf8")) as { version: string };
const MAP_EXT = new Set([".fmap", ".json"]);

function listMaps(): string[] {
  if (!existsSync(MAPS_DIR)) return [];
  return readdirSync(MAPS_DIR)
    .filter((f) => MAP_EXT.has(extname(f)) && f !== "index.json" && statSync(join(MAPS_DIR, f)).isFile())
    .sort();
}

/** index.json: if maps/index.json exists it is served verbatim, else a listing `{ files: [...] }` is synthesized. */
function indexJson(): string {
  const own = join(MAPS_DIR, "index.json");
  if (existsSync(own)) return readFileSync(own, "utf8");
  return JSON.stringify({ files: listMaps() });
}

/**
 * Serves ../../maps at /maps in dev and copies it to dist/maps on build.
 * (A plain `publicDir` would mount it at "/", and we keep public/ free for the editor itself.)
 */
function starterMaps(): Plugin {
  return {
    name: "faultline-starter-maps",
    configureServer(server) {
      server.middlewares.use("/maps", (req, res, next) => {
        const name = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\/+/, "");
        if (name === "" || name === "index.json") {
          res.setHeader("Content-Type", "application/json");
          res.end(indexJson());
          return;
        }
        if (name.includes("..") || name.includes("/")) return next();
        const file = join(MAPS_DIR, name);
        if (!existsSync(file)) return next();
        res.setHeader("Content-Type", name.endsWith(".json") ? "application/json" : "application/octet-stream");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "maps/index.json", source: indexJson() });
      for (const f of listMaps()) {
        this.emitFile({ type: "asset", fileName: `maps/${f}`, source: readFileSync(join(MAPS_DIR, f)) });
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [starterMaps()],
  define: { __EDITOR_VERSION__: JSON.stringify(PKG.version) },
  server: { port: 5174 },
  worker: { format: "es" },
  // three.js lives in the lazy viewport chunk (~230 KB gz); the shell stays small.
  build: { target: "es2022", sourcemap: true, chunkSizeWarningLimit: 1200 },
});
