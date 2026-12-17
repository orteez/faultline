import { describe, expect, it } from "vitest";
import {
  CAMERA_SETTINGS_KEY,
  cameraPosition,
  clampTarget,
  clampZoomLevel,
  DEFAULT_CAMERA_SETTINGS,
  ease,
  edgeDirection,
  type KeyValueStore,
  loadCameraSettings,
  metresPerPixel,
  panDelta,
  panSpeed,
  saveCameraSettings,
  ZOOM_LEVELS,
  zoomPose,
} from "../src/camera.ts";

function memStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("camera zoom", () => {
  it("has three snap levels, closer = steeper", () => {
    expect(ZOOM_LEVELS).toHaveLength(3);
    for (let i = 1; i < 3; i++) {
      expect(ZOOM_LEVELS[i].distance).toBeGreaterThan(ZOOM_LEVELS[i - 1].distance);
      expect(ZOOM_LEVELS[i].pitch).toBeLessThan(ZOOM_LEVELS[i - 1].pitch);
    }
  });
  it("zoomPose hits snap levels exactly and interpolates between", () => {
    for (let i = 0; i < 3; i++) expect(zoomPose(i)).toEqual(ZOOM_LEVELS[i]);
    const mid = zoomPose(0.5);
    expect(mid.distance).toBeCloseTo((ZOOM_LEVELS[0].distance + ZOOM_LEVELS[1].distance) / 2);
    expect(zoomPose(-3)).toEqual(ZOOM_LEVELS[0]);
    expect(zoomPose(9)).toEqual(ZOOM_LEVELS[2]);
  });
  it("clampZoomLevel rounds into range", () => {
    expect(clampZoomLevel(-1)).toBe(0);
    expect(clampZoomLevel(1.4)).toBe(1);
    expect(clampZoomLevel(7)).toBe(2);
  });
  it("ease converges and is frame-rate independent", () => {
    let a = 0;
    for (let i = 0; i < 10; i++) a = ease(a, 1, 0.01);
    const b = ease(0, 1, 0.1);
    expect(a).toBeCloseTo(b, 6);
    expect(ease(0.99999, 1, 1)).toBe(1);
  });
});

describe("camera panning", () => {
  it("pan speed scales linearly with zoom distance", () => {
    expect(panSpeed(190, 1) / panSpeed(45, 1)).toBeCloseTo(190 / 45);
    expect(panSpeed(100, 2)).toBeCloseTo(2 * panSpeed(100, 1));
  });
  it("panDelta: forward is -z at yaw 0, diagonals are normalised, yaw rotates", () => {
    const [x, z] = panDelta(0, -1, 0, 10, 1);
    expect(x).toBeCloseTo(0);
    expect(z).toBeCloseTo(-10);
    const [dx, dz] = panDelta(1, 1, 0, 10, 1);
    expect(Math.hypot(dx, dz)).toBeCloseTo(10);
    const [rx, rz] = panDelta(0, -1, Math.PI / 2, 10, 1);
    expect(rx).toBeCloseTo(-10);
    expect(rz).toBeCloseTo(0);
    expect(panDelta(0, 0, 1, 10, 1)).toEqual([0, 0]);
  });
  it("edgeDirection only inside the margin band", () => {
    expect(edgeDirection(500, 300, 1000, 600, 12)).toEqual([0, 0]);
    expect(edgeDirection(3, 300, 1000, 600, 12)).toEqual([-1, 0]);
    expect(edgeDirection(999, 599, 1000, 600, 12)).toEqual([1, 1]);
    expect(edgeDirection(500, 2, 1000, 600, 12)).toEqual([0, -1]);
    expect(edgeDirection(-5, 300, 1000, 600, 12)).toEqual([0, 0]);
  });
  it("clampTarget keeps the target on the map", () => {
    expect(clampTarget(-5, 300, 256, 256)).toEqual([0, 256]);
    expect(clampTarget(10, 20, 256, 256)).toEqual([10, 20]);
  });
  it("metresPerPixel grows with distance", () => {
    expect(metresPerPixel(100, 50, 800)).toBeCloseTo(2 * metresPerPixel(50, 50, 800));
    expect(metresPerPixel(100, 90, 200)).toBeCloseTo(1);
  });
  it("cameraPosition sits behind (+z) and above the target at yaw 0", () => {
    const [x, y, z] = cameraPosition(10, 10, 0, { distance: 100, pitch: Math.PI / 4 });
    expect(x).toBeCloseTo(10);
    expect(y).toBeCloseTo(70.71, 1);
    expect(z).toBeCloseTo(80.71, 1);
  });
});

describe("camera settings persistence", () => {
  it("round-trips through a store", () => {
    const s = memStore();
    saveCameraSettings(s, { ...DEFAULT_CAMERA_SETTINGS, panSpeed: 2, edgePan: false, zoomLevel: 2 });
    expect(loadCameraSettings(s)).toEqual({ ...DEFAULT_CAMERA_SETTINGS, panSpeed: 2, edgePan: false, zoomLevel: 2 });
  });
  it("defaults on missing / corrupt / out-of-range data", () => {
    const s = memStore();
    expect(loadCameraSettings(s)).toEqual(DEFAULT_CAMERA_SETTINGS);
    expect(loadCameraSettings(undefined)).toEqual(DEFAULT_CAMERA_SETTINGS);
    s.data.set(CAMERA_SETTINGS_KEY, "{not json");
    expect(loadCameraSettings(s)).toEqual(DEFAULT_CAMERA_SETTINGS);
    s.data.set(CAMERA_SETTINGS_KEY, JSON.stringify({ panSpeed: 99, zoomLevel: -4, edgePan: "yes" }));
    expect(loadCameraSettings(s)).toEqual({ ...DEFAULT_CAMERA_SETTINGS, panSpeed: 3, zoomLevel: 0 });
  });
  it("swallows storage errors", () => {
    const bad: KeyValueStore = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => saveCameraSettings(bad, DEFAULT_CAMERA_SETTINGS)).not.toThrow();
    expect(loadCameraSettings(bad)).toEqual(DEFAULT_CAMERA_SETTINGS);
  });
});
