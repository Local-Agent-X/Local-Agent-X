/**
 * Keep a local model's file-read tables in RAM while chat holds the model.
 *
 * Some models keep a large input table in their file and the runtime reads
 * its rows from there (gguf-tensors.ts). The OS file cache decides how fast
 * that is, and other programs push the pages out: qwen4's 13.4 GB table, half
 * evicted, slowed prompt reading from 6,000+ to 24 tokens/s and ran desktop
 * tasks out of time (2026-12-17). A holder process (table-lock-holder.ts)
 * maps those ranges of the same file and locks them, so the runtime's reads
 * stay in memory. One lock at a time, following the chat residency hold:
 * taken when a hold starts on a model with such a table, released when the
 * hold ends or moves to another model.
 *
 * Off unless LAX_LOCK_MODEL_TABLES=1 while it is measured: the lock takes the
 * table's size out of the machine's RAM for as long as the model is held.
 * Only a runtime on this machine (loopback), only a model file that exists
 * here, and only when RAM_LEFT_AFTER_LOCK stays free of the lock.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../logger.js";
import { isLoopbackUrl } from "../local-only-policy.js";
import { fileReadTensorRanges, type TensorRange } from "./gguf-tensors.js";

const logger = createLogger("local-runtimes.table-lock");

/** RAM the rest of the machine keeps after a lock; a lock that would leave less is not taken. */
export const RAM_LEFT_AFTER_LOCK = 16 * 2 ** 30;
const SHOW_TIMEOUT_MS = 5_000;

export function tableLockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LAX_LOCK_MODEL_TABLES === "1";
}

/** What to lock for a model: each file of it that has file-read tables. */
export interface TablePlan { file: string; ranges: TensorRange[] }

/** The model's GGUF files, from the runtime's own modelfile (its FROM lines). */
async function modelFiles(base: string, model: string): Promise<string[]> {
  const res = await fetch(`${base}/api/show`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }), signal: AbortSignal.timeout(SHOW_TIMEOUT_MS),
  });
  if (!res.ok) return [];
  const { modelfile } = (await res.json()) as { modelfile?: string };
  return String(modelfile ?? "").split(/\r?\n/).filter((l) => l.startsWith("FROM ")).map((l) => l.slice(5).trim());
}

/** The lock a model needs, or why it gets none. */
export async function planTableLock(
  base: string, model: string, ramBytes: number = totalmem(),
): Promise<{ plan: TablePlan[] } | { skip: string }> {
  if (!isLoopbackUrl(base)) return { skip: "the runtime is on another machine" };
  const plan: TablePlan[] = [];
  for (const file of await modelFiles(base, model)) {
    if (!existsSync(file)) continue;
    try {
      const ranges = fileReadTensorRanges(file);
      if (ranges.length) plan.push({ file, ranges });
    } catch {
      // A FROM that is not GGUF (an adapter, a projector in another format): nothing to lock in it.
    }
  }
  if (!plan.length) return { skip: "no table read from the file" };
  const bytes = plan.reduce((s, p) => s + p.ranges.reduce((t, r) => t + r.bytes, 0), 0);
  if (ramBytes - bytes < RAM_LEFT_AFTER_LOCK) {
    return { skip: `locking ${gib(bytes)} would leave under ${gib(RAM_LEFT_AFTER_LOCK)} of ${gib(ramBytes)} RAM` };
  }
  return { plan };
}

const gib = (n: number) => `${(n / 2 ** 30).toFixed(1)} GB`;

/** The built holder script beside this module, or null when running from
 *  source (Node cannot run the .ts file on its own). */
function holderScript(): string | null {
  const js = join(dirname(fileURLToPath(import.meta.url)), "table-lock-holder.js");
  return existsSync(js) ? js : null;
}

let held: { key: string; children: ChildProcess[] } | null = null;

/** Start holding `model`'s tables (no-op when off, already held, or not needed). */
export async function lockModelTables(baseUrl: string, model: string): Promise<void> {
  if (!tableLockEnabled()) return;
  const base = baseUrl.replace(/\/+$/, "");
  const key = `${base}|${model}`;
  if (held?.key === key) return;
  releaseModelTables();
  held = { key, children: [] };
  const planned = await planTableLock(base, model).catch((e: Error) => ({ skip: e.message }));
  if ("skip" in planned) {
    logger.info(`no table lock for ${model}: ${planned.skip}`);
    return;
  }
  if (held?.key !== key) return; // released or moved while planning
  const script = holderScript();
  if (!script) {
    logger.info(`no table lock for ${model}: the holder is not built (running from source)`);
    return;
  }
  for (const { file, ranges } of planned.plan) held.children.push(startHolder(script, model, file, ranges));
}

function startHolder(script: string, model: string, file: string, ranges: TensorRange[]): ChildProcess {
  const child = spawn(process.execPath, [script, JSON.stringify({ path: file, ranges })], {
    // Under the desktop app the server's execPath is Electron's; this makes it run as Node.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  child.stdout?.once("data", (line: Buffer) => {
    const said = String(line).trim();
    logger.info(`table lock for ${model} (${ranges.map((r) => r.name).join(", ")}): ${said}`);
  });
  child.on("error", (e) => logger.warn(`table lock for ${model} could not start: ${e.message}`));
  return child;
}

/** Let go of the held tables (hold ended, model switch, shutdown). */
export function releaseModelTables(): void {
  if (!held) return;
  for (const child of held.children) {
    child.stdin?.end(); // the holder exits on end of stdin, and its lock with it
    child.kill();
  }
  held = null;
}
