/**
 * Dedicated Web Worker running golden replays inside the target browser engine (ADR-0020).
 */
import { CONTENT_VERSION } from "@faultline/content";
import { type Command, decodeCommand, encodeCommand, PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION, Sim } from "@faultline/sim";

export interface ReplayTurn {
  tick: number;
  commands: Command[];
}

export interface ReplayDocInput {
  name: string;
  seed: number;
  config: {
    width: number;
    height: number;
    players: number;
    startingSupply?: number;
    chargeTerraform?: boolean;
    fog?: boolean;
  };
  ticks: number;
  hashInterval: number;
  commands: ReplayTurn[];
}

export interface ReplayCheckpoint {
  tick: number;
  hash: number;
}

export interface ReplayRunOutput {
  name: string;
  ticks: number;
  finalHash: number;
  checkpoints: ReplayCheckpoint[];
  elapsedMs: number;
  simVersion: number;
  protocolVersion: number;
  contentVersion: number;
}

type ToReplayWorker = { type: "run"; id: number; doc: ReplayDocInput };
type FromReplayWorker =
  { type: "done"; id: number; result: ReplayRunOutput } | { type: "error"; id: number; message: string };

self.onmessage = (ev: MessageEvent<ToReplayWorker>) => {
  const msg = ev.data;
  if (msg.type !== "run") return;
  try {
    const { doc } = msg;
    const sim = new Sim({
      seed: doc.seed >>> 0,
      width: doc.config.width,
      height: doc.config.height,
      players: doc.config.players,
      startingSupply: doc.config.startingSupply,
      chargeTerraform: doc.config.chargeTerraform,
      fog: doc.config.fog,
    });
    for (const turn of doc.commands) {
      if (turn.tick < doc.ticks) {
        // Round-trip every command through the real wire codec inside the worker.
        const decoded = turn.commands.map((c) => decodeCommand(encodeCommand(c)));
        sim.enqueue(turn.tick, decoded);
      }
    }
    const checkpoints: ReplayCheckpoint[] = [];
    const record = () => checkpoints.push({ tick: sim.tick, hash: sim.stateHash() });
    record();
    const t0 = performance.now();
    while (sim.tick < doc.ticks) {
      sim.step();
      if (sim.tick % doc.hashInterval === 0 || sim.tick === doc.ticks) record();
    }
    const elapsedMs = performance.now() - t0;
    const last = checkpoints[checkpoints.length - 1];
    const reply: FromReplayWorker = {
      type: "done",
      id: msg.id,
      result: {
        name: doc.name,
        ticks: doc.ticks,
        finalHash: last ? last.hash : 0,
        checkpoints,
        elapsedMs,
        simVersion: SIM_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        contentVersion: CONTENT_VERSION,
      },
    };
    self.postMessage(reply);
  } catch (err) {
    const reply: FromReplayWorker = {
      type: "error",
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(reply);
  }
};
