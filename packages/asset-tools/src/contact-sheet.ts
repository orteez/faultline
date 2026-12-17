/**
 * Optional silhouette contact sheet (`fl-assets placeholders --contact-sheet`): renders every unit
 * LOD0 with three.js in headless Chromium (Playwright) as a 96 px color tile plus a 24 px black
 * silhouette — the GDD readability test ("recognizable as a 24 px blob"). Dev artifact only:
 * written to placeholders/preview/, excluded from budgets and the manifest.
 *
 * Soft dependencies: `playwright` (with a preinstalled Chromium) and `three` (resolved from the
 * client app). If either is missing this returns null instead of failing the pipeline.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getIO } from "./io.ts";
import type { PlaceholderReport } from "./placeholders.ts";

interface SheetModel {
  name: string;
  positions: number[];
  colors: number[];
  indices: number[];
}

interface RouteLike {
  request(): { url(): string };
  fulfill(r: { body: string; contentType: string }): Promise<void>;
}

interface PlaywrightLike {
  chromium: {
    launch(o: { args?: string[] }): Promise<{
      newPage(o: { viewport: { width: number; height: number } }): Promise<{
        route(url: string, handler: (route: RouteLike) => void): Promise<void>;
        goto(url: string): Promise<unknown>;
        evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
      }>;
      close(): Promise<void>;
    }>;
  };
}

async function loadModels(dir: string, report: PlaceholderReport): Promise<SheetModel[]> {
  const io = await getIO();
  const out: SheetModel[] = [];
  for (const m of report.models.filter((x) => x.kind === "unit")) {
    const file = m.lods[0]?.file;
    if (!file) continue;
    const doc = await io.read(join(dir, file));
    const node = doc.getRoot().listNodes()[0];
    const prim = node?.getMesh()?.listPrimitives()[0];
    if (!node || !prim) continue;
    const mat = node.getWorldMatrix();
    const pos = prim.getAttribute("POSITION");
    const col = prim.getAttribute("COLOR_0");
    const idx = prim.getIndices();
    if (!pos || !idx) continue;
    const positions: number[] = [];
    const colors: number[] = [];
    const p = [0, 0, 0];
    const c = [1, 1, 1, 1];
    for (let i = 0; i < pos.getCount(); i++) {
      pos.getElement(i, p);
      const [x, y, z] = p as [number, number, number];
      positions.push(
        mat[0] * x + mat[4] * y + mat[8] * z + mat[12],
        mat[1] * x + mat[5] * y + mat[9] * z + mat[13],
        mat[2] * x + mat[6] * y + mat[10] * z + mat[14],
      );
      if (col) col.getElement(i, c);
      colors.push(c[0] as number, c[1] as number, c[2] as number);
    }
    const indices: number[] = [];
    for (let i = 0; i < idx.getCount(); i++) indices.push(idx.getScalar(i));
    out.push({ name: m.base.split("/").pop() ?? m.base, positions, colors, indices });
  }
  return out;
}

export async function renderContactSheet(dir: string, report: PlaceholderReport): Promise<string | null> {
  const require = createRequire(import.meta.url);
  let pw: PlaywrightLike;
  let threeDir: string;
  try {
    pw = require("playwright") as PlaywrightLike;
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const clientRequire = createRequire(join(root, "apps", "client", "package.json"));
    threeDir = dirname(clientRequire.resolve("three"));
  } catch {
    return null;
  }
  const models = await loadModels(dir, report);
  const cols = 9;
  const cell = 96;
  const rows = Math.ceil(models.length / cols);
  const width = cols * cell;
  const height = rows * (cell + 24);
  let browser: Awaited<ReturnType<PlaywrightLike["chromium"]["launch"]>> | null = null;
  try {
    browser = await pw.chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });
    const page = await browser.newPage({ viewport: { width, height } });
    await page.route("http://sheet.local/**", (route) => {
      const url = route.request().url();
      const name = url.slice("http://sheet.local/".length);
      if (name === "index.html") {
        void route.fulfill({ body: "<!doctype html><body style=margin:0></body>", contentType: "text/html" });
      } else {
        void route.fulfill({ body: readFileSync(join(threeDir, name), "utf8"), contentType: "text/javascript" });
      }
    });
    await page.goto("http://sheet.local/index.html");
    const dataUrl = await page.evaluate(
      async (a: { models: SheetModel[]; cols: number; cell: number; width: number; height: number }) => {
        // biome-ignore lint/suspicious/noExplicitAny: three is loaded in the page; its types are not a dependency here.
        const T = (await import("http://sheet.local/three.module.js" as string)) as any;
        // biome-ignore lint/suspicious/noExplicitAny: browser globals; this package compiles without the DOM lib.
        const doc = (globalThis as any).document;
        const canvas = doc.createElement("canvas");
        canvas.width = a.width;
        canvas.height = a.height;
        doc.body.appendChild(canvas);
        const r = new T.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
        r.setScissorTest(true);
        r.setClearColor(0xf4f1ea, 1);
        r.setViewport(0, 0, a.width, a.height);
        r.setScissor(0, 0, a.width, a.height);
        r.clear();
        a.models.forEach((m: SheetModel, i: number) => {
          const g = new T.BufferGeometry();
          g.setAttribute("position", new T.Float32BufferAttribute(m.positions, 3));
          g.setAttribute("color", new T.Float32BufferAttribute(m.colors, 3));
          g.setIndex(m.indices);
          g.computeBoundingSphere();
          const bs = g.boundingSphere;
          const shaded = new T.Mesh(g, new T.MeshLambertMaterial({ vertexColors: true }));
          const black = new T.Mesh(g, new T.MeshBasicMaterial({ color: 0x111111 }));
          const scene = new T.Scene();
          scene.add(new T.HemisphereLight(0xbcd6ff, 0x6b5a44, 1.6));
          const sun = new T.DirectionalLight(0xfff1d6, 2.2);
          sun.position.set(-3, 6, 4);
          scene.add(sun, shaded, black);
          const s = bs.radius * 1.05;
          const cam = new T.OrthographicCamera(-s, s, s, -s, 0.1, s * 10);
          // RTS-like camera: ~50 degrees down, from the front-right so barrels read in profile.
          const dir = new T.Vector3(Math.sin(1.1), 1.43, Math.cos(1.1)).normalize();
          cam.position.copy(bs.center).addScaledVector(dir, s * 4);
          cam.lookAt(bs.center);
          const cx = (i % a.cols) * a.cell;
          const rowTop = Math.floor(i / a.cols) * (a.cell + 24);
          const y = a.height - rowTop - a.cell; // GL origin is bottom-left
          shaded.visible = true;
          black.visible = false;
          r.setViewport(cx, y, a.cell, a.cell);
          r.setScissor(cx, y, a.cell, a.cell);
          r.render(scene, cam);
          shaded.visible = false;
          black.visible = true;
          const sx = cx + (a.cell - 24) / 2;
          r.setViewport(sx, y - 24, 24, 24);
          r.setScissor(sx, y - 24, 24, 24);
          r.render(scene, cam);
        });
        return canvas.toDataURL("image/png") as string;
      },
      { models, cols, cell, width, height },
    );
    const file = join(dir, "preview", "contact_sheet.png");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    return file;
  } catch (e) {
    console.warn(`fl-assets: contact sheet failed: ${(e as Error).message}`);
    return null;
  } finally {
    await browser?.close();
  }
}
