/**
 * Unobtrusive in-build playtest badge and feedback link (FL-039).
 *
 * Loaded lazily inside `game.ts` (never in the boot shell `main.ts`) so the initial
 * shell bundle stays well below the 200 KB gzip budget (ADR-0015).
 */

export const DEFAULT_PLAYTEST_FORM_URL =
  "https://github.com/orteez/faultline/issues/new?template=playtest-feedback.yml";

export type BuildChannel = "local" | "preview" | "playtest" | "release";

export interface BuildMeta {
  readonly channel: BuildChannel;
  readonly ref: string;
  /** The client package's version, set by the build. */
  readonly version?: string;
  readonly formUrl: string;
}

export interface BuildEnv {
  VITE_APP_VERSION?: string;
  VITE_BUILD_CHANNEL?: string;
  VITE_BUILD_REF?: string;
  VITE_PLAYTEST_FORM_URL?: string;
}

export interface FeedbackContext {
  channel: BuildChannel;
  ref: string;
  version?: string;
  backend: string;
  transport: string;
  seed?: number;
  dozerUses?: number;
}

export function resolveBuildMeta(env: BuildEnv = {}): BuildMeta {
  const rawChannel = env.VITE_BUILD_CHANNEL?.trim().toLowerCase();
  const channel: BuildChannel =
    rawChannel === "preview" || rawChannel === "playtest" || rawChannel === "release" ? rawChannel : "local";
  const ref = env.VITE_BUILD_REF?.trim() || "dev";
  const formUrl = env.VITE_PLAYTEST_FORM_URL?.trim() || DEFAULT_PLAYTEST_FORM_URL;
  const version = env.VITE_APP_VERSION?.trim();
  return version ? { channel, ref, formUrl, version } : { channel, ref, formUrl };
}

export function formatBadgeLabel(meta: BuildMeta): string {
  const shortRef = meta.ref.length > 10 ? meta.ref.slice(0, 7) : meta.ref;
  const version = meta.version ? `v${meta.version} · ` : "";
  switch (meta.channel) {
    case "preview":
      return `PR Preview · ${version}${shortRef} · Feedback`;
    case "playtest":
      return `Playtest · ${version}${shortRef} · Feedback`;
    case "release":
      return `Feedback (${version}${shortRef})`;
    case "local":
      return `Dev Build · ${version}Feedback`;
  }
}

export function buildPlaytestFeedbackUrl(baseUrl: string, ctx: FeedbackContext): string {
  const url = new URL(baseUrl);
  const shortRef = ctx.ref.length > 12 ? ctx.ref.slice(0, 7) : ctx.ref;
  url.searchParams.set("build", `${ctx.channel} (${ctx.version ? `v${ctx.version}, ` : ""}${shortRef})`);
  const envParts = [ctx.backend, ctx.transport];
  if (ctx.seed !== undefined) envParts.push(`seed=${ctx.seed}`);
  url.searchParams.set("environment", envParts.join(" · "));
  if (ctx.dozerUses !== undefined) url.searchParams.set("dozer-uses", String(ctx.dozerUses));
  return url.toString();
}

export interface PlaytestBadgeOptions {
  meta: BuildMeta;
  backend: string;
  transport: string;
  seed?: number;
  getDozerUses?: () => number;
}

export class PlaytestBadge {
  private readonly root: HTMLElement;
  private readonly link: HTMLAnchorElement;

  constructor(opts: PlaytestBadgeOptions) {
    const root = document.createElement("div");
    root.id = "playtest-badge";
    Object.assign(root.style, {
      position: "fixed",
      right: "8px",
      bottom: "8px",
      zIndex: "20",
      display: "flex",
      alignItems: "center",
      gap: "6px",
      padding: "5px 10px",
      borderRadius: "999px",
      background: "rgb(10 14 22 / 78%)",
      border: "1px solid rgb(76 98 138 / 55%)",
      font: "12px/1.2 system-ui, -apple-system, 'Segoe UI', sans-serif",
      pointerEvents: "auto",
    });

    const link = document.createElement("a");
    link.textContent = formatBadgeLabel(opts.meta);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    Object.assign(link.style, {
      color: "#9fd4ff",
      textDecoration: "none",
      fontWeight: "600",
    });

    const refresh = () => {
      link.href = buildPlaytestFeedbackUrl(opts.meta.formUrl, {
        channel: opts.meta.channel,
        ref: opts.meta.ref,
        version: opts.meta.version,
        backend: opts.backend,
        transport: opts.transport,
        seed: opts.seed,
        dozerUses: opts.getDozerUses?.(),
      });
    };
    refresh();
    link.addEventListener("pointerenter", refresh);
    link.addEventListener("focus", refresh);
    link.addEventListener("click", refresh);

    root.appendChild(link);
    document.body.appendChild(root);
    this.root = root;
    this.link = link;
  }

  get href(): string {
    return this.link.href;
  }

  dispose(): void {
    this.root.remove();
  }
}
