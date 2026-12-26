/**
 * Time between drawn frames, from the timestamps `requestAnimationFrame` passes in (ADR-0040 §6). Pure.
 *
 * A frame that follows a break in drawing has no interval: the break says nothing about how fast frames are drawn.
 */
export class FrameClock {
  private last: number | null = null;

  /** The time since the drawn frame before (ms), or null when there is none to compare with. */
  frame(timestamp: number | undefined): number | null {
    // The first call of an animation loop may come without one.
    if (timestamp === undefined) return null;
    const interval = this.last === null ? null : timestamp - this.last;
    this.last = timestamp;
    return interval !== null && interval > 0 ? interval : null;
  }

  /** Call when drawing stops for a while: a hidden tab, or a catch-up. */
  reset(): void {
    this.last = null;
  }
}
