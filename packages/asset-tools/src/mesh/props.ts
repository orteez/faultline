/** Neutral map props (GDD "Demolishing props"): rock, tree, bridge, ruin, wall, crystal rock. */
import { box, crystal, cylinder, jitter, roundedBox, sphere, trs } from "./geometry.ts";
import type { Style } from "./style.ts";

export interface PropSpec {
  id: string;
  build: (s: Style) => void;
}

const rock = (s: Style) => {
  s.raw(jitter(roundedBox(s.seg(3, 2), 0.3), 11, 0.18), trs([0, 1.1, 0], [0, 20, 0], [3.4, 2.4, 2.8]), "rock", true);
  s.detail(1, () =>
    s.raw(
      jitter(roundedBox(s.seg(2, 2), 0.3), 12, 0.2),
      trs([1.6, 0.6, 1.0], [0, -30, 10], [1.6, 1.3, 1.5]),
      "rockDark",
      true,
    ),
  );
};

const tree = (s: Style) => {
  s.raw(cylinder(s.seg(6, 4), 0.32, 0.5), trs([0, 1.2, 0], [0, 0, 0], [0.7, 2.4, 0.7]), "bark", true);
  s.raw(
    jitter(sphere(s.seg(8, 4), s.seg(5, 3)), 3, 0.12),
    trs([0, 3.4, 0], [0, 0, 0], [3.2, 2.6, 3.2]),
    "foliage",
    true,
  );
  s.detail(1, () =>
    s.raw(
      jitter(sphere(s.seg(7, 4), s.seg(4, 3)), 4, 0.12),
      trs([0.3, 4.8, -0.2], [0, 0, 0], [2.2, 1.8, 2.2]),
      "grass",
      true,
    ),
  );
};

const bridge = (s: Style) => {
  s.raw(box(), trs([0, 1.6, 0], [0, 0, 0], [4, 0.4, 12]), "wood", true);
  for (const x of [-1.9, 1.9]) {
    s.raw(box(), trs([x, 2.2, 0], [0, 0, 0], [0.2, 0.2, 12]), "wood", true);
    for (const z of [-5.5, -2, 2, 5.5])
      s.detail(0, () => s.raw(box(), trs([x, 1.95, z], [0, 0, 0], [0.2, 0.6, 0.2]), "bark", true));
  }
  for (const z of [-4, 4]) s.raw(cylinder(s.seg(6, 4)), trs([0, 0.7, z], [0, 0, 0], [1.4, 1.6, 1.4]), "concrete", true);
};

const ruin = (s: Style) => {
  s.raw(jitter(box(), 21, 0.05), trs([0, 1.5, -1.5], [0, 0, 4], [6, 3, 0.6]), "concrete", true);
  s.raw(jitter(box(), 22, 0.05), trs([-2.8, 1.0, 0.5], [0, 0, -6], [0.6, 2.0, 4]), "concrete", true);
  s.raw(box(), trs([1.2, 0.3, 1.0], [0, 25, 0], [1.4, 0.6, 1.0]), "rockDark", true);
  s.detail(1, () =>
    s.raw(
      jitter(sphere(s.seg(6, 4), s.seg(4, 3)), 5, 0.15),
      trs([2.4, 2.8, -1.4], [0, 0, 0], [1.8, 1.0, 1.0]),
      "moss",
      true,
    ),
  );
  s.detail(0, () => s.raw(cylinder(s.seg(6, 4)), trs([1.8, 1.2, 1.6], [0, 0, 70], [0.4, 3.0, 0.4]), "metal", true));
};

const wall = (s: Style) => {
  for (let i = 0; i < 3; i++) {
    s.raw(roundedBox(s.seg(3, 2), 0.08), trs([(i - 1) * 2.1, 1.25, 0], [0, 0, 0], [2.0, 2.5, 0.9]), "concrete", true);
    s.detail(1, () => s.raw(box(), trs([(i - 1) * 2.1, 2.7, 0], [0, 0, 0], [1.2, 0.4, 0.9]), "rockDark", true));
  }
};

const crystalRock = (s: Style) => {
  s.raw(jitter(roundedBox(s.seg(2, 2), 0.3), 31, 0.18), trs([0, 0.7, 0], [0, 0, 0], [3.0, 1.4, 2.6]), "rockDark", true);
  const spikes: [number, number, number, number, number][] = [
    [0, 1.2, 0, 0, 3.2],
    [0.8, 1.0, 0.4, 25, 2.2],
    [-0.7, 1.0, -0.3, -30, 2.4],
    [0.2, 1.0, -0.8, 15, 1.8],
  ];
  for (const [i, [x, y, z, tilt, h]] of spikes.entries()) {
    s.detail(i < 2 ? 1 : 0, () =>
      s.raw(
        crystal(s.seg(6, 4)),
        trs([x, y + h / 2, z], [tilt * 0.5, i * 40, tilt], [h * 0.35, h, h * 0.35]),
        "crystal",
        true,
      ),
    );
  }
};

export const PROPS: readonly PropSpec[] = [
  { id: "rock", build: rock },
  { id: "tree", build: tree },
  { id: "bridge", build: bridge },
  { id: "ruin", build: ruin },
  { id: "wall", build: wall },
  { id: "crystal-rock", build: crystalRock },
];
