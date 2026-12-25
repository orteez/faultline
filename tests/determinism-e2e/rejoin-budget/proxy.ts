/**
 * The TCP proxy between the measured page and the relay (ADR-0039 §5). A drop closes the listener, so that the system
 * itself refuses new connections, and destroys the open ones: the browser meets what it would on a dead network, on
 * the same address, port and path as before.
 */
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";

const HOST = "127.0.0.1";

export class DropProxy {
  private readonly open = new Set<Socket>();
  private readonly server: Server;
  port = 0;

  private constructor(targetPort: number) {
    this.server = createServer((client) => {
      const upstream = connect(targetPort, HOST);
      for (const [socket, other] of [
        [client, upstream],
        [upstream, client],
      ]) {
        this.open.add(socket);
        socket.setNoDelay(true);
        socket.on("error", () => other.destroy());
        socket.on("close", () => this.open.delete(socket));
        socket.pipe(other);
      }
    });
  }

  /** Forwards `port` (0 picks a free one) to `targetPort`, both on 127.0.0.1. */
  static async start(targetPort: number, port = 0): Promise<DropProxy> {
    const proxy = new DropProxy(targetPort);
    await proxy.listen(port);
    proxy.port = (proxy.server.address() as AddressInfo).port;
    return proxy;
  }

  /**
   * Cuts every connection and refuses new ones for `ms`. Returns when the proxy listened again, in ms since the epoch,
   * on the clock of `performance.timeOrigin + performance.now()`.
   */
  async drop(ms: number): Promise<number> {
    const closed = this.close();
    await new Promise((done) => setTimeout(done, ms));
    await closed;
    return this.listen(this.port);
  }

  close(): Promise<unknown> {
    const closed = this.server.listening ? once(this.server, "close") : Promise.resolve();
    if (this.server.listening) this.server.close();
    for (const socket of this.open) socket.destroy();
    return closed;
  }

  private listen(port: number): Promise<number> {
    return new Promise((done, fail) => {
      const listening = () => {
        this.server.off("error", failed);
        done(performance.timeOrigin + performance.now());
      };
      const failed = (err: Error) => {
        this.server.off("listening", listening);
        fail(err);
      };
      this.server.once("listening", listening).once("error", failed).listen(port, HOST);
    });
  }
}
