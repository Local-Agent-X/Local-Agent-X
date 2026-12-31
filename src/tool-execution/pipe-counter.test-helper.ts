// A place under a computer's network spelling that is this computer's own: a pipe
// that counts how often something opens it. Windows only.
import { Worker } from "node:worker_threads";

const LISTEN = `const { workerData: { pipe, heard }, parentPort } = require("node:worker_threads");
require("node:net").createServer((s) => { Atomics.add(heard, 0, 1); s.on("error", () => {}); s.destroy(); }).listen(pipe, () => parentPort.postMessage("up"));`;

export interface PipeCounter {
  /** How often the pipe was opened while `act` ran. */
  opensDuring(act: () => unknown): Promise<number>;
  stop(): Promise<unknown>;
}

/** Listens as `//localhost/pipe/<name>`. In a thread of its own: a synchronous
 *  look holds the caller's thread until the pipe answers. */
export async function countPipeOpens(name: string): Promise<PipeCounter> {
  const heard = new Int32Array(new SharedArrayBuffer(4));
  const listener = new Worker(LISTEN, { eval: true, workerData: { pipe: `\\\\.\\pipe\\${name}`, heard } });
  await new Promise((up) => listener.once("message", up));
  return {
    async opensDuring(act) {
      const before = Atomics.load(heard, 0);
      await act();
      await new Promise((done) => setTimeout(done, 20));
      return Atomics.load(heard, 0) - before;
    },
    stop: () => listener.terminate(),
  };
}
