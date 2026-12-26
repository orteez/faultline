import { describe, expect, it } from "vitest";
import {
  buildPlaytestFeedbackUrl,
  DEFAULT_PLAYTEST_FORM_URL,
  formatBadgeLabel,
  resolveBuildMeta,
} from "../src/ui/playtest-badge.ts";

describe("playtest-badge (FL-039)", () => {
  it("resolves build metadata with safe defaults", () => {
    expect(resolveBuildMeta({})).toEqual({
      channel: "local",
      ref: "dev",
      formUrl: DEFAULT_PLAYTEST_FORM_URL,
    });

    expect(
      resolveBuildMeta({
        VITE_BUILD_CHANNEL: "PREVIEW",
        VITE_BUILD_REF: "pr-42",
        VITE_PLAYTEST_FORM_URL: "https://example.com/form",
      }),
    ).toEqual({
      channel: "preview",
      ref: "pr-42",
      formUrl: "https://example.com/form",
    });

    expect(resolveBuildMeta({ VITE_BUILD_CHANNEL: "unknown-channel" }).channel).toBe("local");
  });

  it("shows the version when the build set one", () => {
    const meta = resolveBuildMeta({ VITE_APP_VERSION: "1.2.3", VITE_BUILD_CHANNEL: "playtest", VITE_BUILD_REF: "abc" });
    expect(formatBadgeLabel(meta)).toBe("Playtest · v1.2.3 · abc · Feedback");
    expect(formatBadgeLabel(resolveBuildMeta({ VITE_APP_VERSION: "1.2.3" }))).toBe("Dev Build · v1.2.3 · Feedback");
  });

  it("formats concise labels per channel and truncates long commit SHAs", () => {
    expect(formatBadgeLabel({ channel: "local", ref: "dev", formUrl: DEFAULT_PLAYTEST_FORM_URL })).toBe(
      "Dev Build · Feedback",
    );
    expect(formatBadgeLabel({ channel: "preview", ref: "pr-42", formUrl: DEFAULT_PLAYTEST_FORM_URL })).toBe(
      "PR Preview · pr-42 · Feedback",
    );
    expect(formatBadgeLabel({ channel: "playtest", ref: "3cd8054123456789", formUrl: DEFAULT_PLAYTEST_FORM_URL })).toBe(
      "Playtest · 3cd8054 · Feedback",
    );
    expect(formatBadgeLabel({ channel: "release", ref: "v0.1.0", formUrl: DEFAULT_PLAYTEST_FORM_URL })).toBe(
      "Feedback (v0.1.0)",
    );
  });

  it("appends encoded context params cleanly with or without existing query strings", () => {
    const withExisting = buildPlaytestFeedbackUrl(DEFAULT_PLAYTEST_FORM_URL, {
      channel: "preview",
      ref: "pr-12",
      backend: "WebGL2",
      transport: "transfer",
      seed: 20261216,
      dozerUses: 14,
    });
    const parsedA = new URL(withExisting);
    expect(parsedA.searchParams.get("template")).toBe("playtest-feedback.yml");
    expect(parsedA.searchParams.get("build")).toBe("preview (pr-12)");
    expect(parsedA.searchParams.get("environment")).toBe("WebGL2 · transfer · seed=20261216");
    expect(parsedA.searchParams.get("dozer-uses")).toBe("14");

    const plain = buildPlaytestFeedbackUrl("https://forms.example.com/playtest", {
      channel: "playtest",
      ref: "abcdef1234567890",
      backend: "WebGPU",
      transport: "SharedArrayBuffer",
    });
    const parsedB = new URL(plain);
    expect(parsedB.searchParams.get("build")).toBe("playtest (abcdef1)");
    expect(parsedB.searchParams.get("environment")).toBe("WebGPU · SharedArrayBuffer");
    expect(parsedB.searchParams.has("dozer-uses")).toBe(false);
  });
});
