/**
 * Holds the sim's `shot` and `impact` events until the frame being drawn reaches their tick, so that a shot is
 * seen and heard leaving, and landing, when the health bars say it did. three-free.
 */
import type { SimEvent } from "@faultline/sim";

export type ShotEvent = Extract<SimEvent, { type: "shot" }>;
export type ImpactEvent = Extract<SimEvent, { type: "impact" }>;

/** Events this many ticks behind the drawn frame (a hidden tab) are old news and dropped. */
export const STALE_SHOT_TICKS = 10;
/** The events of a tick arrive with or just after its snapshot; further ahead than this, the match was rewound. */
const REWOUND_TICKS = 100;
const MAX_QUEUED = 4096;

export class ShotFeed {
  private readonly queue: { tick: number; event: ShotEvent | ImpactEvent }[] = [];

  get length(): number {
    return this.queue.length;
  }

  /** The events of the step that produced snapshot `tick`. Others than shots and impacts are left alone. */
  push(tick: number, events: readonly SimEvent[]): void {
    for (const event of events) if (event.type === "shot" || event.type === "impact") this.queue.push({ tick, event });
    if (this.queue.length > MAX_QUEUED) this.queue.splice(0, this.queue.length - MAX_QUEUED);
  }

  /**
   * Hands out what has happened by snapshot `tick`, oldest first. `firedTick` is the sim tick a shot left on, on the
   * same clock as the drawn tick.
   */
  drain(
    tick: number,
    onShot: (event: ShotEvent, firedTick: number) => void,
    onImpact: (event: ImpactEvent) => void,
  ): void {
    const q = this.queue;
    if (q.length > 0 && (q[0] as (typeof q)[number]).tick > tick + REWOUND_TICKS) q.length = 0;
    let n = 0;
    for (; n < q.length; n++) {
      const { tick: at, event } = q[n] as (typeof q)[number];
      if (at > tick) break;
      if (tick - at > STALE_SHOT_TICKS) continue;
      if (event.type === "shot") onShot(event, at - 1);
      else onImpact(event);
    }
    q.splice(0, n);
  }

  clear(): void {
    this.queue.length = 0;
  }
}
