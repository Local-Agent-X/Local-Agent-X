import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One of several processes doing the same locked work at once. `counter` adds
 *  one to a shared number under the lock, and fails if another process is ever
 *  inside with it; `ledger` records learned outcomes. */
const [mode, root, id, rawRounds] = process.argv.slice(2);
const rounds = Number(rawRounds);
const sleep = new Int32Array(new SharedArrayBuffer(4));

// Loading the config links ./workspace, so never from the checkout.
process.chdir(root);

const work = mode === "ledger" ? await ledgerWork() : await counterWork();
writeFileSync(join(root, `ready-${id}`), "ready");
const deadline = Date.now() + 10_000;
while (!existsSync(join(root, "go"))) {
  if (Date.now() > deadline) throw new Error("never told to go");
  Atomics.wait(sleep, 0, 0, 5);
}
for (let round = 0; round < rounds; round++) work(round);

async function counterWork(): Promise<() => void> {
  const { acquireFolderLock } = await import("../../src/persistence/folder-lock.js");
  const { currentProcessIncarnation } = await import("../../src/persistence/process-incarnation.js");
  currentProcessIncarnation();
  const counter = join(root, "counter");
  const inside = join(root, "inside");
  return () => {
    const release = acquireFolderLock(join(root, "counter.lock"), 10_000);
    if (!release) throw new Error("lock timeout");
    try {
      // "wx" throws when another process is inside too.
      closeSync(openSync(inside, "wx"));
      writeFileSync(counter, String(Number(readFileSync(counter, "utf-8")) + 1));
      rmSync(inside);
    } finally { release(); }
  };
}

async function ledgerWork(): Promise<(round: number) => void> {
  const { getRuntimeConfig, setRuntimeConfig } = await import("../../src/config.js");
  const { commitLearnedOutcome, prepareLearnedOutcome } = await import("../../src/protocols/learned-effectiveness.js");
  setRuntimeConfig({ ...getRuntimeConfig(), workspace: join(root, "workspace") });
  return (round) => {
    const opId = `op-${id}-${round}`;
    prepareLearnedOutcome({
      opId, sessionId: `session-${id}`, slug: "learned-contended", versionId: "v1",
      candidateId: "learned-contended", outcome: "clean", timestamp: 1_000 + round,
    });
    commitLearnedOutcome(opId);
  };
}
