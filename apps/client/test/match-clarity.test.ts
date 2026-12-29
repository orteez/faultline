/**
 * What a player is told and when the clock waits for them: enemy casts, the top-centre column, the seed of a local
 * match and the pause behind a menu.
 */
import { LEADERS, POWERS } from "@faultline/content";
import { afterEach, describe, expect, it, vi } from "vitest";
import { menuPause } from "../src/menu-pause.ts";
import { DEFAULT_SEED, resolveSeed } from "../src/seed.ts";
import { enemyPowerAlert } from "../src/ui/alerts.ts";
import { DisasterBanner } from "../src/ui/disaster-banner.ts";
import { MatchFeedback } from "../src/ui/match-feedback.ts";
import { DEFAULT_CLIENT_SETTINGS, SettingsPanel } from "../src/ui/settings-panel.ts";
import { difficultyUrl } from "../src/ui/start-card.ts";
import { TOP_STACK_ID } from "../src/ui/top-stack.ts";
import { TutorialGuide } from "../src/ui/tutorial.ts";

interface FakeEl {
  id: string;
  style: Record<string, string>;
  textContent: string;
  children: FakeEl[];
  readonly childElementCount: number;
  [key: string]: unknown;
}

/** Just enough DOM to build the panels. */
function fakeDom() {
  const all: FakeEl[] = [];
  const make = (): FakeEl => {
    const el: FakeEl = {
      id: "",
      style: {},
      dataset: {},
      textContent: "",
      children: [],
      get childElementCount() {
        return this.children.length;
      },
      setAttribute() {},
      addEventListener() {},
      add() {},
      append(...kids: FakeEl[]) {
        this.children.push(...kids);
      },
      appendChild(kid: FakeEl) {
        this.children.push(kid);
      },
      prepend(kid: FakeEl) {
        this.children.unshift(kid);
      },
      remove() {},
    };
    all.push(el);
    return el;
  };
  const body = make();
  const head = make();
  vi.stubGlobal("document", {
    body,
    head,
    createElement: make,
    getElementById: (id: string) => all.find((el) => el.id === id) ?? null,
  });
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("Option", class {});
  return { body, byId: (id: string) => all.find((el) => el.id === id) as FakeEl };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const at = [10, 20] as const;

describe("enemyPowerAlert", () => {
  it("names the leader and the power, and says what it does", () => {
    const alert = enemyPowerAlert({ powerId: "mara_flood", seen: true, at });
    expect(alert).toMatchObject({ kind: "enemy-power", level: "danger", at });
    expect(alert?.text).toBe(
      "Enemy Mara cast Flood: A surge that batters units, floods low ground and slows enemies 40%. Lasts 20 s.",
    );
  });

  it("does not repeat a duration the description gives, or invent one", () => {
    expect(enemyPowerAlert({ powerId: "mara_deluge", seen: true, at })?.text).not.toContain("Lasts");
    expect(enemyPowerAlert({ powerId: "terra_raise_ridge", seen: true, at })?.text).not.toContain("Lasts");
  });

  it("has words for every power", () => {
    for (const power of POWERS) {
      const leader = LEADERS.find((l) => l.id === power.leader)?.name as string;
      expect(enemyPowerAlert({ powerId: power.id, seen: true, at })?.text).toContain(`${leader} cast ${power.name}`);
    }
  });

  it("keeps a cast in fog to itself, unless it reshapes the whole map", () => {
    expect(enemyPowerAlert({ powerId: "mara_flood", seen: false, at })).toBeNull();
    // Global, but it only speeds up units.
    expect(enemyPowerAlert({ powerId: "kade_blitzkrieg", seen: false, at })).toBeNull();
    const deluge = enemyPowerAlert({ powerId: "mara_deluge", seen: false, at });
    expect(deluge?.text).toContain("Mara cast Deluge");
    expect(deluge?.at).toBeUndefined();
  });

  it("is shown to a player and not to a spectator", () => {
    vi.useFakeTimers();
    for (const [isSpectator, shown] of [
      [false, 1],
      [true, 0],
    ] as const) {
      const dom = fakeDom();
      new MatchFeedback({ localPlayer: 0, isSpectator, onJump: () => {} }).enemyPower({
        powerId: "mara_deluge",
        seen: true,
        at,
      });
      expect(dom.byId("hud-alerts").childElementCount).toBe(shown);
    }
  });
});

describe("top-centre messages", () => {
  it("share one column, in order, instead of fixed places that overlap", () => {
    const dom = fakeDom();
    // Built in the order `game.ts` happens not to show them in.
    new MatchFeedback({ localPlayer: 0, isSpectator: false, onJump: () => {} });
    new DisasterBanner();
    new TutorialGuide({ enabled: true });
    const stack = dom.byId(TOP_STACK_ID);
    expect(stack.style.flexDirection).toBe("column");
    const column = [...stack.children].sort((a, b) => Number(a.style.order) - Number(b.style.order));
    expect(column.map((el) => el.id)).toEqual(["tutorial-banner", "disaster-banner", "hud-alerts"]);
    for (const el of column) expect(el.style.position).toBeUndefined();
  });
});

describe("resolveSeed", () => {
  const seed = (query: string, random = () => 0.5) => resolveSeed(new URLSearchParams(query), random);

  it("is new for each local match without one", () => {
    expect(seed("", () => 0.25)).toBe(250_000);
    expect(seed("?ai=hard&map=snow-ridge", () => 0.75)).toBe(750_000);
    expect(seed("?join=ABCD")).toBe(500_000);
  });

  it("is the URL's when it names one", () => {
    expect(seed("?seed=7")).toBe(7);
    expect(seed("?seed=7&match=x")).toBe(7);
  });

  it("stays the same online, in replays and in the bench", () => {
    for (const query of ["?match=abc", "?match=abc&spectate=1", "?replay=1", "?replayId=r1", "?bench=units300"]) {
      expect(seed(query), query).toBe(DEFAULT_SEED);
    }
  });

  it("is left to chance again by Change difficulty, and kept when it was in the URL", () => {
    expect(new URL(difficultyUrl("http://x/", "hard")).searchParams.has("seed")).toBe(false);
    expect(new URL(difficultyUrl("http://x/?seed=9", "hard")).searchParams.get("seed")).toBe("9");
  });
});

describe("menuPause", () => {
  const local = { online: false, replay: false, spectator: false };

  it("holds a local match for each menu", () => {
    const setHold = vi.fn();
    const pause = menuPause({ setHold }, local);
    pause("setup", true);
    pause("setup", false);
    expect(setHold.mock.calls).toEqual([
      ["setup", true],
      ["setup", false],
    ]);
  });

  it("never touches an online match, a replay or a spectated one", () => {
    const setHold = vi.fn();
    for (const match of [{ online: true }, { replay: true }, { spectator: true }]) {
      menuPause({ setHold }, { ...local, ...match })("settings", true);
    }
    expect(setHold).not.toHaveBeenCalled();
  });

  it("is told when Settings opens and closes", () => {
    fakeDom();
    const onOpenChange = vi.fn();
    const panel = new SettingsPanel({
      initialSettings: { ...DEFAULT_CLIENT_SETTINGS },
      initialKeybinds: {},
      onSettingsChange: () => {},
      onKeybindsChange: () => {},
      onResetTutorial: () => {},
      onOpenChange,
    });
    panel.toggle();
    panel.close();
    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  });
});
