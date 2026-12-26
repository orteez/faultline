import { UNITS } from "@faultline/content";
import { EntityType } from "@faultline/sim";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CEILING, ceilingCurve } from "../src/audio/engine.ts";
import {
  GAME_SFX_THROTTLE_MS,
  GameSfx,
  type GameSfxKind,
  shouldThrottleSound,
  weaponSound,
} from "../src/audio/game-sfx.ts";
import {
  GROUP_VOICES,
  Intensity,
  type Listener,
  place,
  TOTAL_VOICES,
  type Voice,
  VoicePool,
} from "../src/audio/mix.ts";
import { LOOP_PEAK, renderLoop, renderSound, SOUNDS, type SoundId } from "../src/audio/sounds.ts";
import { peakOf } from "../src/audio/synth.ts";

const RATE = 8000;
const ALL_KINDS = Object.keys(GAME_SFX_THROTTLE_MS) as GameSfxKind[];
const ALL_SOUNDS = Object.keys(SOUNDS) as SoundId[];
const HERE: Listener = { x: 0, z: 0, yaw: 0, distance: 95 };

/** `secondsPerSound` moves the audio clock on, so that earlier sounds have finished. */
function createFakeAudioContext(state: AudioContextState = "running", secondsPerSound = 0) {
  const resume = vi.fn(() => Promise.reject(new Error("autoplay blocked")));
  const sources: { loop: boolean; started: boolean; stopped: boolean }[] = [];
  const gains: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> }[] = [];
  const node = <T extends object>(extra: T) => ({ connect: vi.fn((next: unknown) => next), ...extra });
  const param = () => ({ value: 1, setTargetAtTime: vi.fn() });

  class FakeAudioContext {
    state: AudioContextState = state;
    currentTime = 1;
    sampleRate = RATE;
    destination = {};
    resume = resume;
    createBuffer(_channels: number, length: number) {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    }
    createGain() {
      const gain = param();
      gains.push(gain);
      return node({ gain });
    }
    createDynamicsCompressor() {
      return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
    }
    createWaveShaper() {
      return node({ curve: null });
    }
    createStereoPanner() {
      return node({ pan: param() });
    }
    createBufferSource() {
      this.currentTime += secondsPerSound;
      const source = {
        loop: false,
        started: false,
        stopped: false,
        buffer: null as unknown,
        playbackRate: param(),
        connect: vi.fn((next: unknown) => next),
        start: () => {
          source.started = true;
        },
        stop: () => {
          source.stopped = true;
        },
      };
      sources.push(source);
      return source;
    }
  }

  const oneShots = () => sources.filter((s) => !s.loop);
  return { FakeAudioContext, resume, sources, gains, oneShots };
}

const host = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown };
const originals = { AudioContext: host.AudioContext, webkitAudioContext: host.webkitAudioContext };

afterEach(() => {
  for (const key of ["AudioContext", "webkitAudioContext"] as const) {
    if (originals[key] === undefined) delete host[key];
    else host[key] = originals[key];
  }
  vi.restoreAllMocks();
});

describe("synthesis", () => {
  it("renders every sound at its stated peak, finite, without a click at the end", () => {
    for (const id of ALL_SOUNDS) {
      for (let variant = 0; variant < SOUNDS[id].variants; variant++) {
        const data = renderSound(id, RATE, variant);
        expect(data.every(Number.isFinite), id).toBe(true);
        expect(peakOf(data), id).toBeCloseTo(SOUNDS[id].peak, 4);
        expect(Math.abs(data.at(-1) as number), id).toBeLessThan(0.001);
      }
    }
  });

  it("is the same on every load, and its variants differ", () => {
    expect(renderSound("cannon", RATE, 1)).toEqual(renderSound("cannon", RATE, 1));
    expect(renderSound("cannon", RATE, 0)).not.toEqual(renderSound("cannon", RATE, 1));
  });

  it("renders quiet loops with no jump at the seam", () => {
    for (const id of ["wind", "battle"] as const) {
      const data = renderLoop(id, RATE);
      expect(peakOf(data)).toBeCloseTo(LOOP_PEAK[id], 4);
      expect(Math.abs((data.at(-1) as number) - (data[0] as number))).toBeLessThan(LOOP_PEAK[id] / 2);
    }
  });

  it("gives each kind of attacker its own weapon", () => {
    const of = (id: string) =>
      weaponSound(
        EntityType.Unit,
        UNITS.findIndex((u) => u.id === id),
      );
    expect(of("vg_rifle_squad")).toBe("rifle");
    expect(of("vg_rocket_team")).toBe("rocket");
    expect(weaponSound(EntityType.Building, 0)).toBe("turret");
    const used = new Set(UNITS.map((u, i) => (u.damage > 0 ? weaponSound(EntityType.Unit, i) : null)));
    for (const id of ["rifle", "autogun", "rocket", "cannon", "artillery", "energy", "acid"] as const) {
      expect(used.has(id), id).toBe(true);
    }
  });
});

describe("mixing", () => {
  it("fades and pans with distance from the view, and drops what is too far", () => {
    const centre = place(0, 0, HERE);
    const right = place(50, 0, HERE);
    const left = place(-50, 0, HERE);
    expect(centre?.pan).toBe(0);
    expect(right?.gain).toBeLessThan(centre?.gain ?? 0);
    expect(right?.pan).toBeGreaterThan(0);
    expect(left?.pan).toBeLessThan(0);
    expect(place(500, 500, HERE)).toBeNull();
    // Turned half way round, the same point is on the other side.
    expect(place(50, 0, { ...HERE, yaw: Math.PI })?.pan).toBeLessThan(0);
    expect(place(0, 0, { ...HERE, distance: 190 })?.gain).toBeLessThan(centre?.gain ?? 0);
  });

  it("caps each group and the total, letting only louder sounds push quieter ones out", () => {
    const pool = new VoicePool<Voice>();
    const voice = (group: Voice["group"], loudness: number): Voice => ({ group, loudness, ends: 10 });
    for (let i = 0; i < GROUP_VOICES.weapon; i++) expect(pool.admit(voice("weapon", 0.5), 0).ok).toBe(true);
    expect(pool.admit(voice("weapon", 0.4), 0).ok).toBe(false);
    expect(pool.admit(voice("weapon", 0.9), 0).evicted?.loudness).toBe(0.5);
    for (const group of ["impact", "death", "terrain", "ui", "alert"] as const) {
      for (let i = 0; i < GROUP_VOICES[group]; i++) pool.admit(voice(group, 0.5), 0);
      expect(pool.size).toBeLessThanOrEqual(TOTAL_VOICES);
    }
    expect(pool.countOf("alert")).toBe(GROUP_VOICES.alert);
    expect(pool.countOf("impact")).toBeLessThan(GROUP_VOICES.impact);
    // Finished voices free their places.
    expect(pool.admit(voice("weapon", 0.1), 11).ok).toBe(true);
    expect(pool.size).toBe(1);
  });

  it("raises the battle layer with fighting and lets it fall away", () => {
    const heat = new Intensity();
    for (let i = 0; i < 200; i++) heat.add(0.02);
    expect(heat.value).toBe(1);
    expect(heat.update(1)).toBeLessThan(1);
    expect(heat.update(60)).toBe(0);
  });

  it("never lets a sample past the ceiling", () => {
    const curve = ceilingCurve();
    expect(peakOf(curve)).toBeLessThanOrEqual(CEILING);
    for (let i = 1; i < curve.length; i++) expect(curve[i]).toBeGreaterThanOrEqual(curve[i - 1] as number);
  });
});

describe("GameSfx", () => {
  it("clamps levels and ignores nonsense", () => {
    const sfx = new GameSfx();
    sfx.setLevels({ masterVolume: 2.5, sfxVolume: -0.4, ambientVolume: 9, muted: true });
    expect([sfx.masterVolume, sfx.sfxVolume, sfx.ambientVolume, sfx.muted]).toEqual([1, 0, 1, true]);
    sfx.setLevels({ masterVolume: Number.NaN, sfxVolume: Number.POSITIVE_INFINITY });
    expect([sfx.masterVolume, sfx.sfxVolume]).toEqual([1, 0]);
  });

  it("throttles by interval", () => {
    expect(shouldThrottleSound(Number.NEGATIVE_INFINITY, 100, 90)).toBe(false);
    expect(shouldThrottleSound(100, 189, 90)).toBe(true);
    expect(shouldThrottleSound(100, 190, 90)).toBe(false);
    expect(shouldThrottleSound(500, 100, 90)).toBe(false);
  });

  it("is a silent no-op without WebAudio", () => {
    delete host.AudioContext;
    delete host.webkitAudioContext;
    const sfx = new GameSfx();
    for (const [i, kind] of ALL_KINDS.entries()) expect(sfx.play(kind, i * 10_000)).toBe(false);
    expect(sfx.playAt("cannon", 0, 0, 0)).toBe(false);
  });

  it("plays every cue, survives a blocked resume, and stays quiet when muted", () => {
    const fake = createFakeAudioContext("suspended", 10);
    host.AudioContext = fake.FakeAudioContext;
    const sfx = new GameSfx();
    for (const [i, kind] of ALL_KINDS.entries()) expect(sfx.play(kind, i * 10_000), kind).toBe(true);
    expect(sfx.play("uiClick", 1_000_000)).toBe(true);
    expect(sfx.play("uiClick", 1_000_010)).toBe(false);
    expect(fake.resume).toHaveBeenCalled();
    // The wind and drum loops.
    expect(fake.sources.filter((s) => s.loop && s.started)).toHaveLength(2);
    sfx.setLevels({ muted: true });
    expect(sfx.play("victory", 2_000_000)).toBe(false);
  });

  it("keeps a battle of hundreds of shots within the voice limits", () => {
    const fake = createFakeAudioContext();
    host.AudioContext = fake.FakeAudioContext;
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const sfx = new GameSfx();
    const snapshot = new Int32Array(64);
    sfx.frame({ dt: 0.016, nowMs: now, listener: HERE, all: snapshot, sees: () => true });
    for (let i = 0; i < 600; i++) {
      sfx.shot(EntityType.Unit, i % UNITS.length, (i % 40) - 20, 0);
      sfx.impact(EntityType.Unit, i % UNITS.length, 0, (i % 30) - 15, i % 7 === 0);
      now += 0.4;
    }
    const sounding = fake.oneShots().filter((s) => s.started && !s.stopped).length;
    expect(sounding).toBeGreaterThan(0);
    expect(sounding).toBeLessThanOrEqual(TOTAL_VOICES);
  });

  it("is silent for shots when the match stands still, and for those far from the view", () => {
    const fake = createFakeAudioContext();
    host.AudioContext = fake.FakeAudioContext;
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const sfx = new GameSfx();
    const snapshot = new Int32Array(64);
    const frame = () => sfx.frame({ dt: 0.016, nowMs: now, listener: HERE, all: snapshot, sees: () => true });
    frame();
    sfx.shot(EntityType.Unit, 0, 900, 900);
    sfx.impact(EntityType.Unit, 0, 900, 900, true);
    expect(fake.oneShots()).toHaveLength(0);
    now += 5000;
    frame();
    sfx.shot(EntityType.Unit, 0, 0, 0);
    expect(fake.oneShots()).toHaveLength(0);
  });

  it("keeps firing when frames are slow", () => {
    const fake = createFakeAudioContext();
    host.AudioContext = fake.FakeAudioContext;
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const sfx = new GameSfx();
    const snapshot = new Int32Array(64);
    sfx.frame({ dt: 0.1, nowMs: now, listener: HERE, all: snapshot, sees: () => true });
    now += 900;
    // The shots of the next slow frame arrive before that frame is reported.
    sfx.shot(EntityType.Unit, 0, 0, 0);
    expect(fake.oneShots().length).toBeGreaterThan(0);
  });
});
