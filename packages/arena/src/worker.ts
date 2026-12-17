/** worker_threads entry for runBatch: runs specs it is sent and posts results back. */
import { parentPort } from "node:worker_threads";
import { prepareMaps } from "./maps.ts";
import { type MatchSpec, runMatch } from "./match.ts";

export type ToWorker = { type: "run"; index: number; spec: MatchSpec } | { type: "exit" };
export type FromWorker =
  | { type: "result"; index: number; result: ReturnType<typeof runMatch> }
  | { type: "error"; index: number; message: string };

const port = parentPort;
if (port) {
  port.on("message", async (msg: ToWorker) => {
    if (msg.type === "exit") {
      port.close();
      return;
    }
    try {
      await prepareMaps([msg.spec]);
      const result = runMatch(msg.spec);
      port.postMessage({ type: "result", index: msg.index, result } satisfies FromWorker);
    } catch (err) {
      const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
      port.postMessage({ type: "error", index: msg.index, message } satisfies FromWorker);
    }
  });
}
