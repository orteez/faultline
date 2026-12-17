import { describe, expect, it } from "vitest";
import { sfxKindForEvent } from "../src/audio/terraform-sfx.ts";
import { CameraNudge, sanitizeCameraSettings } from "../src/camera.ts";
import { TerraformParticleSim } from "../src/render/terraform-juice.ts";

describe("FL-036 terraform juice (particles, camera nudge, reduced motion, SFX)", () => {
  it("emits dust puffs and debris chunks that move, bounce on ground, and expire", () => {
    const sim = new TerraformParticleSim();
    sim.emitEdit(20, 3.75, 24, 1, 1);
    expect(sim.dust.length).toBe(16);
    expect(sim.debris.length).toBe(12);

    // Advance 0.1 s: dust rises and debris arcs above ground.
    sim.update(0.1, () => 3.75);
    expect(sim.dust.every((p) => p.y > 3.75)).toBe(true);
    expect(sim.debris.some((p) => p.y > 4.0)).toBe(true);

    // Advance past lifetime (1.2 s total): all particles expire cleanly.
    for (let i = 0; i < 24; i++) sim.update(0.05, () => 3.75);
    expect(sim.dust.length).toBe(0);
    expect(sim.debris.length).toBe(0);
  });

  it("applies a damped camera nudge and disables it completely when reducedMotion is true", () => {
    const nudge = new CameraNudge();
    nudge.trigger(0.65, false, 10, 0);
    nudge.update(0.016, false);
    expect(Math.hypot(nudge.offsetX, nudge.offsetY, nudge.offsetZ)).toBeGreaterThan(0.1);

    // Decays back to zero.
    for (let i = 0; i < 60; i++) nudge.update(0.016, false);
    expect(nudge.offsetX).toBe(0);
    expect(nudge.offsetY).toBe(0);
    expect(nudge.offsetZ).toBe(0);

    // Reduced motion prevents any nudge impulse or offset.
    nudge.trigger(1.5, true, 10, 5);
    nudge.update(0.016, true);
    expect(nudge.offsetX).toBe(0);
    expect(nudge.offsetY).toBe(0);
    expect(nudge.offsetZ).toBe(0);

    // Sanitizer preserves explicit reducedMotion setting.
    expect(sanitizeCameraSettings({ reducedMotion: true }).reducedMotion).toBe(true);
    expect(sanitizeCameraSettings({ reducedMotion: false }).reducedMotion).toBe(false);
  });

  it("maps terraform outcomes to the right SFX kind", () => {
    expect(sfxKindForEvent(true, 1)).toBe("raise");
    expect(sfxKindForEvent(true, -1)).toBe("lower");
    expect(sfxKindForEvent(true, 0)).toBe("ramp");
    expect(sfxKindForEvent(false, 1)).toBe("reject");
    expect(sfxKindForEvent(false, 0)).toBe("reject");
  });
});
