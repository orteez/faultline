import { afterEach, describe, expect, it, vi } from "vitest";
import { GAME_SFX_THROTTLE_MS, GameSfx, type GameSfxKind, shouldThrottleSound } from "../src/audio/game-sfx.ts";

const ALL_KINDS: readonly GameSfxKind[] = [
  "orderAck",
  "shot",
  "explosion",
  "buildStart",
  "buildComplete",
  "powerCast",
  "telegraphWarning",
  "cpCapture",
  "victory",
  "defeat",
  "uiClick",
];

function createFakeAudioContext(state: AudioContextState = "running") {
  const resume = vi.fn(() => Promise.reject(new Error("autoplay blocked")));
  const oscillators: { type: string; startedAt: number; stoppedAt: number }[] = [];
  const bufferSources: { startedAt: number; stoppedAt: number }[] = [];

  class FakeAudioContext {
    state: AudioContextState = state;
    currentTime = 1.0;
    sampleRate = 8000;
    destination = {};
    resume = resume;

    createBuffer(_channels: number, length: number) {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    }

    createOscillator() {
      const osc = {
        type: "sine",
        frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn((node: unknown) => node),
        start: vi.fn((t: number) => {
          entry.startedAt = t;
        }),
        stop: vi.fn((t: number) => {
          entry.stoppedAt = t;
        }),
      };
      const entry = { type: osc.type, startedAt: 0, stoppedAt: 0 };
      oscillators.push(entry);
      return osc;
    }

    createBiquadFilter() {
      return {
        type: "bandpass",
        frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        Q: { setValueAtTime: vi.fn() },
        connect: vi.fn((node: unknown) => node),
      };
    }

    createGain() {
      return {
        gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn((node: unknown) => node),
      };
    }

    createBufferSource() {
      const entry = { startedAt: 0, stoppedAt: 0 };
      bufferSources.push(entry);
      return {
        buffer: null as unknown,
        connect: vi.fn((node: unknown) => node),
        start: vi.fn((t: number) => {
          entry.startedAt = t;
        }),
        stop: vi.fn((t: number) => {
          entry.stoppedAt = t;
        }),
      };
    }
  }

  return { FakeAudioContext, resume, oscillators, bufferSources };
}

describe("shouldThrottleSound", () => {
  it("allows first play and enforces minimum interval boundaries", () => {
    expect(shouldThrottleSound(Number.NEGATIVE_INFINITY, 100, 90)).toBe(false);
    expect(shouldThrottleSound(100, 100, 90)).toBe(true);
    expect(shouldThrottleSound(100, 189, 90)).toBe(true);
    expect(shouldThrottleSound(100, 190, 90)).toBe(false);
    expect(shouldThrottleSound(100, 250, 90)).toBe(false);
  });

  it("never throttles with non-positive interval or clock reset", () => {
    expect(shouldThrottleSound(100, 101, 0)).toBe(false);
    expect(shouldThrottleSound(100, 101, -20)).toBe(false);
    expect(shouldThrottleSound(500, 100, 90)).toBe(false);
  });
});

describe("GameSfx", () => {
  const originalAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext;
  const originalWebkitAudioContext = (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext;

  afterEach(() => {
    const host = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown };
    if (originalAudioContext === undefined) delete host.AudioContext;
    else host.AudioContext = originalAudioContext;
    if (originalWebkitAudioContext === undefined) delete host.webkitAudioContext;
    else host.webkitAudioContext = originalWebkitAudioContext;
    vi.restoreAllMocks();
  });

  it("starts with expected defaults and clamps volume levels", () => {
    const sfx = new GameSfx();
    expect(sfx.masterVolume).toBe(0.7);
    expect(sfx.sfxVolume).toBe(0.8);
    expect(sfx.muted).toBe(false);

    sfx.setLevels({ masterVolume: 2.5, sfxVolume: -0.4, muted: true });
    expect(sfx.masterVolume).toBe(1);
    expect(sfx.sfxVolume).toBe(0);
    expect(sfx.muted).toBe(true);

    sfx.setLevels({ masterVolume: Number.NaN, sfxVolume: Number.POSITIVE_INFINITY });
    expect(sfx.masterVolume).toBe(1);
    expect(sfx.sfxVolume).toBe(0);

    sfx.masterVolume = 0.35;
    sfx.sfxVolume = -1;
    expect(sfx.masterVolume).toBe(0.35);
    expect(sfx.sfxVolume).toBe(0);
  });

  it("enforces required per-sound minimum throttle intervals", () => {
    expect(GAME_SFX_THROTTLE_MS.shot).toBeGreaterThanOrEqual(90);
    expect(GAME_SFX_THROTTLE_MS.explosion).toBeGreaterThanOrEqual(120);
    expect(GAME_SFX_THROTTLE_MS.orderAck).toBeGreaterThanOrEqual(80);
    expect(GAME_SFX_THROTTLE_MS.uiClick).toBeGreaterThanOrEqual(40);
  });

  it("is a safe no-op in Node without AudioContext and logs no errors", () => {
    const host = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown };
    delete host.AudioContext;
    delete host.webkitAudioContext;
    const errorSpy = vi.spyOn(console, "error");

    const sfx = new GameSfx();
    for (const [i, kind] of ALL_KINDS.entries()) {
      expect(() => sfx.play(kind, i * 1000)).not.toThrow();
      expect(sfx.play(kind, i * 1000)).toBe(false);
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("lazily creates AudioContext, throttles rapid cues, and handles suspended resume failures silently", () => {
    const fake = createFakeAudioContext("suspended");
    const host = globalThis as { AudioContext?: unknown };
    host.AudioContext = fake.FakeAudioContext;
    const errorSpy = vi.spyOn(console, "error");

    const sfx = new GameSfx();
    expect(sfx.play("shot", 1000)).toBe(true);
    expect(sfx.play("shot", 1040)).toBe(false);
    expect(sfx.play("shot", 1090)).toBe(true);
    expect(fake.resume).toHaveBeenCalled();
    expect(fake.bufferSources.length).toBeGreaterThanOrEqual(2);

    // Every cue kind synthesizes cleanly without errors.
    for (const [i, kind] of ALL_KINDS.entries()) {
      expect(sfx.play(kind, 5000 + i * 1000)).toBe(true);
    }

    // Muting prevents playback.
    sfx.setLevels({ muted: true });
    expect(sfx.play("explosion", 90000)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
