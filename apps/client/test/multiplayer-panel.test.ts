import type { MatchStateDisaster } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { DisasterBanner, formatDisasterBanner } from "../src/ui/disaster-banner.ts";
import { formatNetworkStatus, MultiplayerPanel } from "../src/ui/multiplayer-panel.ts";

function makeDisaster(overrides: Partial<MatchStateDisaster> = {}): MatchStateDisaster {
  return {
    disasterId: "sinkhole",
    name: "Sinkhole Surge",
    phase: "warning",
    cx: 40,
    cy: 60,
    x: 80.4,
    y: 120.7,
    radiusM: 18,
    remainingTicks: 100,
    totalTicks: 200,
    ...overrides,
  };
}

describe("formatNetworkStatus", () => {
  it("hides strip when not in multiplayer", () => {
    expect(
      formatNetworkStatus({
        inMultiplayer: false,
        connectionState: "connected",
        rttMs: 42,
        inputDelayTicks: 3,
        stalled: true,
        desyncTick: 100,
        aiTakeoverPlayers: [0],
      }),
    ).toEqual({
      visible: false,
      dotColor: "idle",
      dotLabel: "Offline",
      rttText: "—",
      delayText: "—",
      bannerKind: "none",
      bannerText: "",
      showDownloadReport: false,
      takeoverBadges: [],
    });
  });

  it("shows connected ok and high-latency warn states with rounded RTT and delay", () => {
    expect(
      formatNetworkStatus({
        inMultiplayer: true,
        connectionState: "connected",
        rttMs: 41.6,
        inputDelayTicks: 3,
      }),
    ).toEqual({
      visible: true,
      dotColor: "ok",
      dotLabel: "Connected",
      rttText: "42 ms",
      delayText: "3t",
      bannerKind: "none",
      bannerText: "",
      showDownloadReport: false,
      takeoverBadges: [],
    });

    const highPing = formatNetworkStatus({
      inMultiplayer: true,
      connectionState: "connected",
      rttMs: 210,
      inputDelayTicks: 6,
    });
    expect(highPing.dotColor).toBe("warn");
    expect(highPing.rttText).toBe("210 ms");
    expect(highPing.delayText).toBe("6t");
  });

  it("handles connecting, stall, reconnecting, closed, and rejected transitions", () => {
    expect(formatNetworkStatus({ inMultiplayer: true, connectionState: "connecting" })).toMatchObject({
      visible: true,
      dotColor: "warn",
      dotLabel: "Connecting",
      bannerKind: "none",
    });

    expect(
      formatNetworkStatus({
        inMultiplayer: true,
        connectionState: "connected",
        stalled: true,
        rttMs: 60,
        inputDelayTicks: 3,
      }),
    ).toMatchObject({
      dotColor: "warn",
      dotLabel: "Stalled",
      bannerKind: "stall",
      bannerText: "Waiting for server…",
      showDownloadReport: false,
    });

    expect(
      formatNetworkStatus({
        inMultiplayer: true,
        connectionState: "reconnecting",
        stalled: true,
      }),
    ).toMatchObject({
      dotColor: "warn",
      dotLabel: "Reconnecting",
      bannerKind: "reconnecting",
      bannerText: "Reconnecting…",
    });

    expect(formatNetworkStatus({ inMultiplayer: true, connectionState: "closed" })).toMatchObject({
      dotColor: "danger",
      dotLabel: "Disconnected",
      bannerKind: "offline",
      bannerText: "Disconnected",
    });

    expect(formatNetworkStatus({ inMultiplayer: true, connectionState: "rejected" })).toMatchObject({
      dotColor: "danger",
      dotLabel: "Rejected",
      bannerKind: "rejected",
      bannerText: "Connection rejected",
    });
  });

  it("prioritizes desync banner with download button and formats sorted unique AI takeover badges", () => {
    const view = formatNetworkStatus({
      inMultiplayer: true,
      connectionState: "reconnecting",
      stalled: true,
      desyncTick: 450,
      aiTakeoverPlayers: [1, 0, 1],
      rttMs: 55,
      inputDelayTicks: 4,
    });
    expect(view).toMatchObject({
      visible: true,
      dotColor: "danger",
      dotLabel: "Desync",
      bannerKind: "desync",
      bannerText: "Desync detected at tick 450",
      showDownloadReport: true,
      takeoverBadges: ["AI commanding Player 1", "AI commanding Player 2"],
    });
  });

  it("gracefully constructs and operates MultiplayerPanel in Node without document", () => {
    const panel = new MultiplayerPanel();
    expect(panel.isOpen).toBe(false);
    panel.show();
    expect(panel.isOpen).toBe(true);
    panel.toggle();
    expect(panel.isOpen).toBe(false);
    panel.hide();
    expect(panel.isOpen).toBe(false);
    panel.setLobbyState({ joinCode: "WXYZ", shareUrl: "https://example.test/?join=WXYZ", queuing: true });
    const view = panel.setNetworkStatus({ inMultiplayer: true, connectionState: "connected", rttMs: 33 });
    expect(view.rttText).toBe("33 ms");
    expect(panel.networkStatus.visible).toBe(true);
    panel.showQuickPingToast({ playerId: 0, kind: "attack", x: 10, y: 20 });
    panel.dispose();
  });
});

describe("formatDisasterBanner", () => {
  it("hides banner when disaster is null", () => {
    expect(formatDisasterBanner(null)).toEqual({
      visible: false,
      phase: "none",
      label: "",
      countdownText: "",
      progressPct: 0,
      coordsText: "",
    });
  });

  it("formats warning phase with countdown seconds, progress percentage, and coords", () => {
    expect(formatDisasterBanner(makeDisaster({ phase: "warning", remainingTicks: 61, totalTicks: 100 }))).toEqual({
      visible: true,
      phase: "warning",
      label: "Incoming: Sinkhole Surge",
      countdownText: "4s",
      progressPct: 39,
      coordsText: "(80m, 121m)",
    });
  });

  it("formats active phase and clamps progress bounds cleanly", () => {
    expect(
      formatDisasterBanner(
        makeDisaster({ name: "Quake Rift", phase: "active", remainingTicks: 40, totalTicks: 200, x: 12, y: 34 }),
      ),
    ).toEqual({
      visible: true,
      phase: "active",
      label: "Active: Quake Rift",
      countdownText: "2s left",
      progressPct: 80,
      coordsText: "(12m, 34m)",
    });

    expect(formatDisasterBanner(makeDisaster({ remainingTicks: -10, totalTicks: 100 })).progressPct).toBe(100);
    expect(formatDisasterBanner(makeDisaster({ remainingTicks: 150, totalTicks: 100 })).progressPct).toBe(0);
    expect(formatDisasterBanner(makeDisaster({ remainingTicks: 20, totalTicks: 0 })).progressPct).toBe(0);
  });

  it("gracefully constructs, updates, and disposes DisasterBanner in Node without document", () => {
    const banner = new DisasterBanner();
    expect(banner.update(null).visible).toBe(false);
    expect(banner.update(makeDisaster()).phase).toBe("warning");
    banner.dispose();
  });
});
