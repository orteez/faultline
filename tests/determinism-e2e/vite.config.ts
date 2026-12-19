import { defineConfig } from "vite";

const coi = process.env.FAULTLINE_COI === "1";
const coiHeaders = coi
  ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
  : undefined;

export default defineConfig({
  base: "./",
  server: { headers: coiHeaders },
  preview: { headers: coiHeaders },
  worker: { format: "es" },
  build: { target: "es2022" },
});
