import { defineConfig } from "vite";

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
