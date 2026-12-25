/**
 * Whether the sim is running history, and how far it is: the world is not drawn meanwhile. Fed by `SimClient` from the
 * worker's messages. Pure and DOM-free.
 */
export class CatchUpTracker {
  /** True from a `rebuild`, or a `catchingUp` match state, until the sim is level and its frame has arrived. */
  active = false;
  /** How many catch-ups have started: tells a view that one came and went between two of its frames. */
  count = 0;
  /** 0..1, never going backwards within one catch-up. */
  progress = 0;
  onChange: () => void = () => {};

  private from = 0;
  private target = 0;
  /** A `rebuild` is posted: whatever arrives before its `restored` is about the replaced sim. */
  private restoring = false;
  /** This catch-up replaces the sim, so it runs to `target` however the worker paces it. */
  private rebuild = false;
  /** The worker is in history mode. */
  private inHistory = false;
  private reached = false;
  private shownTick = -1;
  private endTick: number | null = null;

  /** `rebuild` was posted; `target` is the relay's current turn. */
  begin(target: number): void {
    this.start(0, target);
    this.rebuild = true;
    this.restoring = true;
  }

  restored(tick: number): void {
    if (!this.restoring) return;
    this.restoring = false;
    this.inHistory = false;
    this.shownTick = tick;
  }

  /** A match state flagged `catchingUp`. */
  history(tick: number, behind: number): void {
    if (this.restoring) return;
    // Without a rebuild (a tab that fell behind), the backlog says how far there is to go.
    if (!this.active) this.start(tick, tick + behind);
    this.inHistory = true;
    this.endTick = null;
    this.advance(tick);
  }

  /** The worker left history mode. */
  historyEnd(tick: number): void {
    if (this.restoring) return;
    this.inHistory = false;
    // A rebuild fed slower than it runs leaves the mode short of its target.
    if (this.active && (!this.rebuild || this.reached || tick >= this.target)) this.end(tick);
  }

  /** A render snapshot arrived. */
  snapshot(tick: number): void {
    if (this.restoring) return;
    this.shownTick = tick;
    if (!this.active) return;
    this.advance(tick);
    if (this.endTick !== null) this.end(this.endTick);
  }

  /** The worker reached the rebuild's target. Outside history mode, that is the end. */
  caughtUp(): void {
    if (this.restoring || !this.active) return;
    this.reached = true;
    if (!this.inHistory) this.end(this.shownTick);
  }

  private start(from: number, target: number): void {
    this.from = from;
    this.target = target;
    this.progress = 0;
    this.rebuild = false;
    this.inHistory = false;
    this.reached = false;
    this.endTick = null;
    this.active = true;
    this.count++;
    this.onChange();
  }

  private advance(tick: number): void {
    const span = this.target - this.from;
    const next = span > 0 ? Math.min(1, (tick - this.from) / span) : 0;
    if (next <= this.progress) return;
    this.progress = next;
    this.onChange();
  }

  /** Ends once the frame for `tick` is in, so that nothing older gets drawn. */
  private end(tick: number): void {
    this.endTick = tick;
    if (this.shownTick < tick) return;
    this.endTick = null;
    this.active = false;
    this.progress = 1;
    this.onChange();
  }
}
