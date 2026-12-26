import { DISASTERS } from "@faultline/content";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Lobby } from "../src/net/api-client.ts";
import type { DisasterScene } from "../src/render/disaster-zone.ts";
import { DisasterBanner, formatDisasterBanner } from "../src/ui/disaster-banner.ts";
import { formatNetworkStatus, MultiplayerPanel } from "../src/ui/multiplayer-panel.ts";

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
      bannerText: "Reconnecting… Your orders are not being sent",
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

  it("shows Spectating dotLabel when spectating is true", () => {
    expect(
      formatNetworkStatus({
        inMultiplayer: true,
        connectionState: "connected",
        spectating: true,
        rttMs: 48,
        inputDelayTicks: 2,
      }),
    ).toEqual({
      visible: true,
      dotColor: "ok",
      dotLabel: "Spectating",
      rttText: "48 ms",
      delayText: "2t",
      bannerKind: "none",
      bannerText: "",
      showDownloadReport: false,
      takeoverBadges: [],
    });

    expect(
      formatNetworkStatus({
        inMultiplayer: true,
        connectionState: "idle",
        spectating: true,
      }),
    ).toMatchObject({
      visible: true,
      dotColor: "idle",
      dotLabel: "Spectating",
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
    panel.setRecentReplays([
      {
        id: "r1",
        name: "Test Match",
        savedAtMs: 1000,
        mapId: "basin",
        mode: "2v2",
        ticks: 1800,
        seed: 7,
        bytes: 2048,
      },
    ]);
    const view = panel.setNetworkStatus({
      inMultiplayer: true,
      connectionState: "connected",
      rttMs: 33,
      spectating: true,
    });
    expect(view.rttText).toBe("33 ms");
    expect(view.dotLabel).toBe("Spectating");
    expect(panel.networkStatus.visible).toBe(true);
    panel.showToast({ playerId: 0, kind: "attack", x: 10, y: 20 });
    panel.dispose();
  });
});

interface FakeEl {
  focus: () => void;
  tagName: string;
  id: string;
  type: string;
  value: string;
  placeholder: string;
  textContent: string;
  title: string;
  disabled: boolean;
  style: Record<string, string>;
  attributes: Record<string, string>;
  children: FakeEl[];
  listeners: Map<string, Array<(event: { target: FakeEl }) => void>>;
  appendChild: (child: FakeEl) => FakeEl;
  append: (...nodes: FakeEl[]) => void;
  replaceChildren: (...nodes: FakeEl[]) => void;
  replaceWith: (node: FakeEl) => void;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (event: string, fn: (event: { target: FakeEl }) => void) => void;
  click: () => void;
  remove: () => void;
}

function createFakeDom() {
  const makeEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      id: "",
      type: "",
      value: "",
      placeholder: "",
      textContent: "",
      title: "",
      disabled: false,
      style: {},
      attributes: {},
      children: [],
      listeners: new Map(),
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      replaceWith(node) {
        const parent = findEls(body, (candidate) => candidate.children.includes(this))[0];
        if (parent) parent.children[parent.children.indexOf(this)] = node;
      },
      setAttribute(k, v) {
        this.attributes[k] = v;
      },
      addEventListener(event, fn) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
      },
      focus() {},
      click() {
        for (const fn of this.listeners.get("click") ?? []) {
          fn({ target: this });
        }
      },
      remove() {
        const idx = body.children.indexOf(this);
        if (idx >= 0) body.children.splice(idx, 1);
      },
    };
    return el;
  };
  const body = makeEl("body");
  return {
    document: {
      body,
      createTextNode: (text: string) => Object.assign(makeEl("#text"), { textContent: text }),
      createElement: (tag: string) => makeEl(tag),
    },
    body,
  };
}

function findEls(root: FakeEl, pred: (el: FakeEl) => boolean): FakeEl[] {
  const out: FakeEl[] = [];
  if (pred(root)) out.push(root);
  for (const child of root.children) {
    out.push(...findEls(child, pred));
  }
  return out;
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

describe("MultiplayerPanel DOM behavior", () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  it("supports mode selector, spectate button, recent replays list, and hides quick pings while spectating", () => {
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });

    const onCreateMatch = vi.fn();
    const onQuickPlay = vi.fn();
    const onConnectDirect = vi.fn();
    const onSpectateMatch = vi.fn();
    const onPlayLocalReplay = vi.fn();

    const panel = new MultiplayerPanel({
      defaultRelayUrl: "ws://relay.test/ws",
      onCreateMatch,
      onQuickPlay,
      onConnectDirect,
      onSpectateMatch,
      onPlayLocalReplay,
    });

    const modal = must(
      body.children.find((el) => el.id === "multiplayer-modal"),
      "multiplayer modal",
    );
    const hudStrip = must(
      body.children.find((el) => el.id === "network-hud-strip"),
      "network hud strip",
    );

    // Default mode is 1v1; switching to 2v2 propagates to Create and Quick Play.
    const mode2v2 = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.attributes["data-mode"] === "2v2")[0],
      "2v2 mode button",
    );
    mode2v2.click();
    expect(mode2v2.attributes["aria-pressed"]).toBe("true");

    const quickPlayBtn = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.textContent === "Quick Play 2v2")[0],
      "Quick Play 2v2 button",
    );
    quickPlayBtn.click();
    expect(onQuickPlay).toHaveBeenCalledWith("2v2");

    const createBtn = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.textContent === "Create Private Match")[0],
      "Create Private Match button",
    );
    createBtn.click();
    expect(onCreateMatch).toHaveBeenCalledWith("2v2");

    // Direct Connect and Spectate Match share Relay URL and Match ID inputs.
    const inputs = findEls(modal, (el) => el.tagName === "INPUT");
    const relayInput = must(
      inputs.find((el) => el.value === "ws://relay.test/ws"),
      "relay URL input",
    );
    const matchInput = must(
      inputs.find((el) => el.placeholder === "Match ID"),
      "match ID input",
    );
    relayInput.value = "ws://live.test/ws";
    matchInput.value = "match-99";

    const directBtn = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.textContent === "Direct Connect")[0],
      "Direct Connect button",
    );
    const spectateBtn = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.textContent === "Spectate Match")[0],
      "Spectate Match button",
    );
    directBtn.click();
    spectateBtn.click();
    expect(onConnectDirect).toHaveBeenCalledWith("ws://live.test/ws", "match-99");
    expect(onSpectateMatch).toHaveBeenCalledWith("ws://live.test/ws", "match-99");

    // Recent Replays section populates and invokes onPlayLocalReplay with id.
    panel.setRecentReplays([
      {
        id: "local-abc",
        name: "Ridge Clash",
        savedAtMs: 5000,
        mapId: "ridge",
        mode: "2v2",
        ticks: 2400,
        seed: 42,
        bytes: 4096,
      },
    ]);
    const replayBtn = must(
      findEls(modal, (el) => el.tagName === "BUTTON" && el.attributes["data-replay-id"] === "local-abc")[0],
      "recent replay button",
    );
    replayBtn.click();
    expect(onPlayLocalReplay).toHaveBeenCalledWith("local-abc");

    // Spectating shows badge and hides quick-ping buttons.
    panel.setNetworkStatus({ inMultiplayer: true, connectionState: "connected", spectating: true, rttMs: 25 });
    const specBadge = must(findEls(hudStrip, (el) => el.textContent === "Spectating")[0], "Spectating badge");
    const attackBtn = must(
      findEls(hudStrip, (el) => el.tagName === "BUTTON" && el.textContent === "Attack")[0],
      "Attack ping button",
    );
    const pingRow = must(
      hudStrip.children.find((child) => child.children.includes(attackBtn)),
      "quick ping row",
    );
    expect(specBadge.style.display).toBe("inline-flex");
    expect(pingRow.style.display).toBe("none");

    // Non-spectator state hides badge and restores quick-ping buttons.
    panel.setNetworkStatus({ inMultiplayer: true, connectionState: "connected", spectating: false, rttMs: 25 });
    expect(specBadge.style.display).toBe("none");
    expect(pingRow.style.display).toBe("flex");

    panel.dispose();
  });
});

describe("MultiplayerPanel coop bots", () => {
  const originalDocument = globalThis.document;
  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
  });

  it("replaces only the rows that changed, and keeps the picked difficulty", () => {
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
    const onSetBot = vi.fn();
    const panel = new MultiplayerPanel({ onSetBot });
    const host = { slot: 0, team: 0, occupied: true, ready: false, host: true, leader: "terra" };
    const open = (slot: number) => ({ slot, team: 0, occupied: false, ready: false, host: false });
    const lobby = (second: typeof host | ReturnType<typeof open>, third: typeof second = open(2)): Lobby => ({
      matchId: "m",
      joinCode: "ABCDEF",
      mapId: "snow-ridge",
      mode: "coop",
      disasters: "off",
      maxPlayers: 3,
      playerCount: 1,
      status: "open",
      slots: [host, second, third],
      yourSlot: 0,
    });
    const modal = must(
      body.children.find((el) => el.id === "multiplayer-modal"),
      "multiplayer modal",
    );
    const pickers = () => findEls(modal, (el) => el.attributes["aria-label"] === "Bot difficulty for slot 3");

    panel.setLobbyState({ joinCode: "ABCDEF", lobby: lobby(open(1)) });
    const first = must(pickers()[0], "difficulty picker");
    first.value = "brutal";
    for (const fn of first.listeners.get("change") ?? []) fn({ target: first });
    // Someone joins, then picks a leader. Neither may replace a control in slot 3: a click under way would be lost.
    const guest = { ...host, slot: 1, host: false };
    panel.setLobbyState({ lobby: lobby(guest) });
    panel.setLobbyState({ lobby: lobby({ ...guest, leader: "mara" }) });
    expect(findEls(modal, (el) => el.textContent.includes("Mara · not ready"))).toHaveLength(1);
    expect(pickers()).toHaveLength(1);
    expect(pickers()[0]).toBe(first);
    // Slot 3 is taken and freed: its own row is rebuilt, in the same place.
    panel.setLobbyState({ lobby: lobby(guest, { ...host, slot: 2, host: false }) });
    expect(pickers()).toHaveLength(0);
    panel.setLobbyState({ lobby: lobby(guest) });
    const rebuilt = must(pickers()[0], "rebuilt picker");
    expect(rebuilt).not.toBe(first);
    const rows = findEls(modal, (el) => / · Team \d · /.test(el.textContent)).map((el) => el.textContent[0]);
    expect(rows).toEqual(["1", "2", "3"]);
    expect(rebuilt.value).toBe("brutal");
    panel.dispose();
  });
});

describe("MultiplayerPanel ready button", () => {
  const originalDocument = globalThis.document;
  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
  });

  it("writes the label only when it changes, so a poll cannot swallow a click in WebKit", () => {
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
    const panel = new MultiplayerPanel({});
    const lobby = (ready: boolean): Lobby => ({
      matchId: "m",
      joinCode: "ABCDEF",
      mapId: "snow-ridge",
      mode: "1v1",
      disasters: "off",
      maxPlayers: 2,
      playerCount: 1,
      status: "open",
      slots: [
        { slot: 0, team: 0, occupied: true, ready, host: true, leader: "terra" },
        { slot: 1, team: 1, occupied: false, ready: false, host: false },
      ],
      yourSlot: 0,
    });
    const modal = must(
      body.children.find((el) => el.id === "multiplayer-modal"),
      "multiplayer modal",
    );
    const button = must(findEls(modal, (el) => el.textContent === "Ready")[0], "ready button");
    const writes: string[] = [];
    let label = "Ready";
    Object.defineProperty(button, "textContent", {
      get: () => label,
      set: (value: string) => {
        label = value;
        writes.push(value);
      },
    });

    panel.setLobbyState({ joinCode: "ABCDEF", lobby: lobby(false) });
    panel.setLobbyState({ lobby: lobby(false) });
    expect(writes).toEqual([]);
    panel.setLobbyState({ lobby: lobby(true) });
    panel.setLobbyState({ lobby: lobby(true) });
    expect(writes).toEqual(["Not ready"]);
    panel.dispose();
  });
});

describe("formatDisasterBanner", () => {
  it("hides banner when disaster is null", () => {
    expect(formatDisasterBanner(null)).toEqual({
      visible: false,
      stage: "none",
      title: "",
      effect: "",
      progressPct: 0,
    });
  });

  const scene = (overrides: Partial<DisasterScene> = {}): DisasterScene => ({
    id: "earthquake",
    name: "Earthquake",
    def: must(
      DISASTERS.find((d) => d.id === (overrides.id ?? "earthquake")),
      "disaster",
    ),
    stage: "warning",
    key: "k",
    seconds: 8,
    progressPct: 20,
    zone: { hit: new Int32Array(1), low: new Int32Array(0), global: false, water: false, bounds: null },
    zoneAlpha: 1,
    marker: true,
    pulse: 0,
    moving: true,
    banner: true,
    ...overrides,
  });

  it("names the disaster, counts down and says what it does, without coordinates", () => {
    expect(formatDisasterBanner(scene(), false)).toEqual({
      visible: true,
      stage: "warning",
      title: "Incoming: Earthquake · 8 s",
      effect: "Splits the ground: one side rises, one drops. Damages turrets and outlying structures",
      progressPct: 20,
    });
    expect(formatDisasterBanner(scene({ stage: "struck" }), false).title).toBe("Struck: Earthquake");
    expect(formatDisasterBanner(scene({ stage: "over" }), false).title).toBe("Struck: Earthquake");
    expect(formatDisasterBanner(scene({ stage: "over", banner: false }), false).visible).toBe(false);
    expect(formatDisasterBanner(null).visible).toBe(false);
  });

  it("says of the flood only what is true of this one", () => {
    const flood = (stage: DisasterScene["stage"], low: number, water: boolean) =>
      formatDisasterBanner(
        scene({
          id: "flash_flood",
          name: "Flash flood",
          stage,
          seconds: 41,
          zone: { hit: new Int32Array(1), low: new Int32Array(low), global: false, water, bounds: null },
        }),
        false,
      );
    expect(flood("warning", 3, false).effect).toBe(
      "Slows all units inside for 60 s, aircraft too. Marked ground floods",
    );
    expect(flood("warning", 0, false).effect).toBe(
      "Slows all units inside for 60 s, aircraft too. No ground here will flood",
    );
    expect(flood("lasting", 0, true)).toMatchObject({
      title: "Flood · 41 s",
      effect: "Units caught stay slowed. Water slows ground units",
    });
    expect(flood("lasting", 0, false).effect).toBe("Units caught stay slowed");
  });

  it("promises a loss of sight from a sandstorm only with fog of war", () => {
    const storm = scene({ id: "sandstorm", name: "Sandstorm / blizzard", stage: "lasting", seconds: 32 });
    expect(formatDisasterBanner(storm, true)).toMatchObject({
      title: "Sandstorm / blizzard · 32 s",
      effect: "Sight halved, aircraft slowed",
    });
    expect(formatDisasterBanner(storm, false).effect).toBe("Aircraft slowed");
    expect(formatDisasterBanner(scene({ id: "meteor_shower", name: "Meteor shower" }), false).effect).toBe(
      "Heavy damage. Leaves a crystal core: destroy it for +250 Supply",
    );
  });

  it("gracefully constructs, updates, and disposes DisasterBanner in Node without document", () => {
    const banner = new DisasterBanner();
    expect(banner.update(null).visible).toBe(false);
    expect(banner.update(scene()).stage).toBe("warning");
    banner.dispose();
  });
});

describe("MultiplayerPanel name field", () => {
  const originalDocument = globalThis.document;
  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
  });

  const open = (opts: ConstructorParameters<typeof MultiplayerPanel>[0] = {}) => {
    const { document, body } = createFakeDom();
    Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
    const data = new Map<string, string>([["faultline.playerName", "Ada\u202E"]]);
    const nameStorage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    const panel = new MultiplayerPanel({ nameStorage, ...opts });
    const modal = must(
      body.children.find((el) => el.id === "multiplayer-modal"),
      "multiplayer modal",
    );
    const input = must(findEls(modal, (el) => el.id === "multiplayer-name")[0], "name field");
    const type = (value: string) => {
      input.value = value;
      for (const event of ["input", "change"]) for (const fn of input.listeners.get(event) ?? []) fn({ target: input });
    };
    return { panel, modal, input, data, type };
  };

  it("has a label, remembers a cleaned name of at most 24 characters, and offers it", () => {
    const { panel, modal, input, data, type } = open();
    const label = must(findEls(modal, (el) => el.tagName === "LABEL" && el.attributes.for === input.id)[0], "label");
    expect(label.textContent).toBe("Your name");
    expect(panel.displayName).toBe("Ada");
    type(`  ${"\u{1F30B}".repeat(30)}`);
    expect([...panel.displayName].length).toBeLessThanOrEqual(24);
    expect(data.get("faultline.playerName")).toBe(panel.displayName);
    type("");
    expect(panel.displayName).toBe("");
    expect(data.has("faultline.playerName")).toBe(false);
    panel.dispose();
  });

  it("is off while joining, seated, queuing or in a match, and a poll leaves what is typed alone", () => {
    const { panel, input } = open();
    for (const state of [{ entering: true }, { joinCode: "ABCD" }, { queuing: true }]) {
      panel.setLobbyState({ entering: false, joinCode: null, queuing: false, ...state });
      expect(input.disabled).toBe(true);
    }
    panel.setLobbyState({ entering: false, joinCode: null, queuing: false });
    expect(input.disabled).toBe(false);
    input.value = "half ty";
    panel.setLobbyState({ message: "Queue cancelled." });
    expect(input.value).toBe("half ty");
    panel.setNetworkStatus({ inMultiplayer: true, connectionState: "connected" });
    expect(input.disabled).toBe(true);
    panel.setNetworkStatus({ inMultiplayer: true, connectionState: "closed", matchEndText: "Match over" });
    expect(input.disabled).toBe(false);
    panel.dispose();
  });

  it("is off from the start on a match page", () => {
    const { panel, input } = open({ inMatch: true });
    expect(input.disabled).toBe(true);
    panel.dispose();
  });

  it("waits on an invite for a name, and joins on Enter, also without one", () => {
    const onJoinMatch = vi.fn();
    const onDismissInvite = vi.fn();
    const { panel, modal, input } = open({ onJoinMatch, onDismissInvite });
    panel.invite("ABCDEF");
    const hint = must(findEls(modal, (el) => el.id === "multiplayer-invite")[0], "invite hint");
    expect(panel.isOpen).toBe(true);
    expect(hint.textContent).toBe("You're invited to lobby ABCDEF. Pick a name, then press Join.");
    expect(hint.style.display).toBe("block");
    expect(input.disabled).toBe(false);
    input.value = "";
    for (const fn of input.listeners.get("keydown") ?? []) fn({ target: input, key: "Enter" } as never);
    expect(onJoinMatch).toHaveBeenCalledWith("ABCDEF");
    panel.setLobbyState({ entering: true });
    expect(hint.style.display).toBe("none");
    panel.hide();
    expect(onDismissInvite).not.toHaveBeenCalled();
    panel.dispose();
  });

  it("drops an invite when the panel is closed", () => {
    const onDismissInvite = vi.fn();
    const { panel } = open({ onDismissInvite });
    panel.invite("ABCDEF");
    panel.hide();
    panel.hide();
    expect(onDismissInvite).toHaveBeenCalledTimes(1);
    panel.dispose();
  });

  it("shows another player's markup as text, without overrides", () => {
    const { panel, modal } = open();
    panel.setLobbyState({
      joinCode: "ABCDEF",
      lobby: {
        matchId: "m",
        joinCode: "ABCDEF",
        mapId: "snow-ridge",
        mode: "1v1",
        disasters: "off",
        maxPlayers: 2,
        playerCount: 1,
        status: "open",
        slots: [{ slot: 0, team: 0, occupied: true, ready: false, host: true, displayName: "<b>x\u202E" }],
        yourSlot: 0,
      },
    });
    expect(findEls(modal, (el) => el.textContent === "<b>x")).toHaveLength(1);
    panel.dispose();
  });
});
