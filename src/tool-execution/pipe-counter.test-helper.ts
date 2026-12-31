// Places under a computer's network spelling that are this computer's own: pipes
// that count how often something opens one of them. Windows only.
import { Worker } from "node:worker_threads";

const LISTEN = `const { workerData: { names, heard }, parentPort } = require("node:worker_threads");
let up = 0;
for (const name of names) require("node:net").createServer((s) => { Atomics.add(heard, 0, 1); s.on("error", () => {}); s.destroy(); })
  .listen("\\\\\\\\.\\\\pipe\\\\" + name, () => { if (++up === names.length) parentPort.postMessage("up"); });`;

/** What git asks for in a folder it takes for a git dir or an object store. The folder
 *  itself is no pipe: one name cannot be both, and nothing hears a look at it alone. */
const GIT_ASKS_FOR = ["HEAD", "commondir", "config", "config.worktree", "gitdir", "index", "objects", "refs", "packed-refs", "info\\alternates", "pack"];

export interface PipeCounter {
  /** How often one of the places was opened while `act` ran. */
  opensDuring(act: () => unknown): Promise<number>;
  stop(): Promise<unknown>;
}

/** Listens as `//localhost/pipe/<name>`, and as the files git looks for in
 *  `//localhost/pipe/<gitFolder>`. In a thread of its own: a synchronous look holds
 *  the caller's thread until the pipe answers. */
export async function countPipeOpens(name: string, gitFolder?: string): Promise<PipeCounter> {
  const heard = new Int32Array(new SharedArrayBuffer(4));
  const names = [name, ...(gitFolder === undefined ? [] : GIT_ASKS_FOR.map((file) => `${gitFolder}\\${file}`))];
  const listener = new Worker(LISTEN, { eval: true, workerData: { names, heard } });
  await new Promise((up, failed) => { listener.once("message", up); listener.once("error", failed); });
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
