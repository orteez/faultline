# ADR-0006: Sim worker and render bridge — SharedArrayBuffer when isolated, transferable double buffer otherwise

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related:** [ADR-0003](0003-deterministic-lockstep-simulation.md), [ADR-0005](0005-ecs-data-layout.md), [ADR-0007](0007-rendering-threejs-webgpu.md), [ADR-0010](0010-netcode-transport-relay.md), [ADR-0015](0015-performance-budgets-quality-tiers.md)

## Context

The sim runs at 20 Hz in a dedicated Worker (ADR-0003); the renderer runs on the main
thread at the display rate (60–144 Hz+). The main thread needs, every frame, the
positions/orientations/state of up to ~1,000 renderable entities, plus discrete events
(shots, deaths, terrain edits, sounds).

`SharedArrayBuffer` (SAB) requires cross-origin isolation (COOP `same-origin` + COEP
`require-corp` or `credentialless`). Our own site can send those headers, but portal
hosts embed us in iframes they control: **CrazyGames and Poki do not provide COOP/COEP;
itch.io offers SAB only behind an opt-in toggle**, and COEP breaks third-party ad/SDK
scripts portals inject. We must run well in both worlds without a separate build.

Rendering at the 20 Hz tick rate would look like a slideshow on a 144 Hz monitor.

## Decision

**One bridge API, two transports chosen at runtime by `self.crossOriginIsolated`.**

```ts
interface RenderBridge {
  latest(): { prev: SnapshotView; curr: SnapshotView; currTick: number; tickArrivedAt: number };
  events(): Iterable<SimEvent>;          // drained once per frame
}
const bridge = crossOriginIsolated ? new SabBridge(worker) : new PostMessageBridge(worker);
```

**Render snapshot layout** (written by the worker at the end of each tick, phase 10 of
ADR-0005; floats here are fine, this is render-only):

```
header (64 B): u32 tick, u32 count, u32 terrainEpoch, u32 fogEpoch, ...
entities: count × 32 B, ascending entity index
  u32 handle | u16 typeId | u8 ownerSlot | u8 flags(selected-able, burrowed, cloaked, dying)
  f32 x | f32 y | f32 z | u16 yaw(BAM16) | u16 animState | u16 hpPermille | u16 extra
```

1,000 entities → 32 KB per snapshot. Fog: one `Uint8Array` per team visibility mip
(64×64 = 4 KB), only when `fogEpoch` changes. Terrain: never copied whole — the event
stream carries dirty chunk ids, and the renderer pulls chunk heights (512 B per chunk)
through the same transport.

**Transport A — SAB (isolated).** A triple buffer of three snapshot slots in one SAB
plus an `Int32Array` control word. The worker writes into the free slot, then
`Atomics.store(ctrl, LATEST, slot)`; the main thread `Atomics.exchange`s to claim it.
No copies, no messages, no locks held across frames. Events use a SAB ring buffer
(64 KB, overflow → fallback postMessage).

**Transport B — transferable double buffer (portals).** Two `ArrayBuffer`s ping-pong:
the worker fills one and `postMessage(buf, [buf])` transfers it (zero-copy ownership
move); the main thread reads it, keeps it as `prev` until the next arrives, then
transfers the older one back. If the main thread has not returned a buffer, the worker
allocates a third (cap 4) rather than blocking the sim. Events ride in the same message.
Cost measured at ~0.05–0.2 ms per message at 20 Hz: negligible.

**Interpolation.** The renderer draws at
`renderTime = now - tickArrivedAt` mapped into `alpha = clamp(renderTime / 50 ms, 0, 1)`
between `prev` and `curr`; positions lerp, yaw slerps the short way (BAM16 diff). This
adds ≤ 1 tick (50 ms) of visual delay — acceptable because command latency is already
input-delay-bound (ADR-0003). If the next tick is late (`alpha > 1`) we hold at `curr`
(no extrapolation: lockstep stalls should look like a pause, not rubber-banding). When
the worker is catching up (multiple ticks per slice) it posts only the newest two.
Entities present in `curr` but not `prev` spawn without lerp; `dying` flag drives death
animations for a short client-side tail.

**Immediate feedback stays on the main thread.** Selection, hover, move markers, command
acknowledgement barks, UI and camera never wait for the worker. Input → command →
`postMessage` to worker → relay. The sim never blocks the UI; the UI never blocks the sim.

**Worker clock and background tabs.** The worker runs its own loop: it ticks when a turn
is available, driven by turn messages and a `setTimeout(…, 0..50)` pacer, never by
`requestAnimationFrame` (which hidden tabs suspend). Dedicated-worker timers are not
subject to the main-thread intensive throttling, so the sim keeps consuming turns while
hidden. On `visibilitychange → visible` the renderer resyncs to the latest snapshot.

**Portal/embedding constraints.**
- No reliance on COOP/COEP, `SharedArrayBuffer`, `Atomics.wait` on main thread, or
  top-level navigation. Feature detection only (`crossOriginIsolated`).
- Worker script is same-origin with the iframe document (bundled by Vite); fallback to a
  Blob URL worker if a host serves assets from a different CDN origin.
- Our own domain ships `COOP: same-origin`, `COEP: credentialless` (lets CDN images load
  without CORP headers) to get Transport A.
- Storage via `localStorage`/IndexedDB is best-effort (partitioned/blocked in some
  iframes); nothing in the bridge depends on it.

## Alternatives considered

1. **SAB only, require cross-origin isolation.** *Rejected:* excludes CrazyGames/Poki,
   our largest discovery channels, and breaks portal ad SDKs.
2. **postMessage of structured-clone objects.** *Rejected:* allocates thousands of
   objects per tick on both sides; GC spikes on the main thread.
3. **Sim on the main thread, render from the same arrays.** *Rejected:* see ADR-0003
   (frame drops, background-tab stalls).
4. **OffscreenCanvas renderer in a worker, UI on main.** *Rejected for now:* WebGPU in
   workers and OffscreenCanvas support vary (Safari), input/UI would need its own bridge,
   and three.js tooling assumes main-thread. Revisit later.
5. **Extrapolation instead of interpolation.** *Rejected:* units in RTS turn and stop
   abruptly; extrapolation produces visible overshoot and snapping.

## Consequences

**Positive**
- Same build runs on our site (zero-copy SAB) and every portal (transferables).
- Smooth motion at any refresh rate; sim cost independent of frame rate.
- UI latency is decoupled from network and sim latency.

**Negative / costs**
- Two transports to test; both are covered by the same bridge conformance tests.
- One extra tick (≤ 50 ms) of visual latency.
- Render snapshot duplicates ~32 KB/tick of data; trivial but nonzero.

## Verification

- Bridge conformance test (Vitest + Playwright) runs against both transports: identical
  frame sequences for a recorded replay.
- Playwright matrix with and without COOP/COEP headers, and inside a cross-origin
  iframe without isolation, all reach a playable match.
- Frame-time trace on the reference laptop at 144 Hz: bridge work < 0.3 ms per frame p95;
  no main-thread GC > 2 ms attributable to the bridge.
- Hidden-tab test: tab hidden for 30 s keeps consuming turns (worker tick lag < 1 s
  on return).

## Revisit when

- Major portals ship cross-origin isolation (drop Transport B).
- OffscreenCanvas + WebGPU in workers is reliable in Safari (consider render worker).
- Entity count in snapshots exceeds ~4,000 (consider quantized 16-bit positions).
