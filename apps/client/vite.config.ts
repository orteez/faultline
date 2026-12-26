import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Repo-root maps/ directory (starter maps written by the content pipeline). */
const MAPS_DIR = resolve(import.meta.dirname, "../../maps");
const MAP_EXT = new Set([".fmap", ".json"]);

function listMaps(): string[] {
  if (!existsSync(MAPS_DIR)) return [];
  return readdirSync(MAPS_DIR)
    .filter((f) => MAP_EXT.has(extname(f)) && f !== "index.json" && statSync(join(MAPS_DIR, f)).isFile())
    .sort();
}

function indexJson(): string {
  const own = join(MAPS_DIR, "index.json");
  if (existsSync(own)) return readFileSync(own, "utf8");
  return JSON.stringify({ files: listMaps() });
}

/** Serves ../../maps at /maps in dev and copies it to dist/maps on build. */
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

const VERSION: string = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")).version;

/** Writes version.json beside the page, so anyone can ask a deployed site what it is running. */
function versionFile(): Plugin {
  return {
    name: "faultline-version-file",
    generateBundle() {
      const source = JSON.stringify({ version: VERSION, ref: process.env.VITE_BUILD_REF || "dev" });
      this.emitFile({ type: "asset", fileName: "version.json", source });
    },
  };
}

/**
 * Set FAULTLINE_COI=1 to serve with COOP/COEP headers (crossOriginIsolated → the
 * SharedArrayBuffer snapshot path). Default is OFF to match portal embeds (itch,
 * CrazyGames, Poki), where the transferable-ArrayBuffer path is what players get.
 */
const coi = process.env.FAULTLINE_COI === "1";
const coiHeaders = coi
  ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
  : undefined;

export default defineConfig({
  base: "./",
  plugins: [starterMaps(), versionFile()],
  define: { "import.meta.env.VITE_APP_VERSION": JSON.stringify(VERSION) },
  server: { headers: coiHeaders },
  preview: { headers: coiHeaders },
  worker: { format: "es" },
  build: {
    target: "es2022",
    sourcemap: true,
    reportCompressedSize: true,
    chunkSizeWarningLimit: 1200,
  },
});
