/**
 * Programs kept running across restarts: process_start / process_restart with
 * `keep_running`, recorded in ~/.lax/kept-processes.json and started again,
 * through the same spawn path, every time Local Agent X starts.
 *
 * Why: every program process_start runs ends with LAX (process-session.ts
 * endAllSessionsNow). On 2026-12-12 a game server the agent ran for the user's
 * family went down with an app restart, and the agent, to keep it up, wrote a
 * Windows Startup file and launched the server from it in a window of its own.
 * LAX could then neither show its output nor stop it, and the in-app browser
 * refused it as a server LAX did not start. A kept program stays one LAX
 * runs: its output, its port and its stop are LAX's, after a restart too.
 *
 * Keeping one is the owner's to ask for (the policy row's `schedulesWork`,
 * keyed on the `keep_running` argument): what it leaves runs on after the
 * turn. Stopping it (process_kill, or a kill of the run that started it)
 * forgets it; a program that ends on its own is started again at the next
 * launch. Secrets are kept by name only and read from the vault at each start.
 * The store only: kept-process-boot.ts starts them, process-session.ts keeps
 * and forgets them as sessions start and stop.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import type { SecretEnv } from "./shell-secret-env.js";

export interface KeptProcess {
  /** Stable across restarts; the live session that runs it carries it as `keptAs`. */
  key: string;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  secretEnv?: SecretEnv;
  keptAt: string;
}

function storePath(): string {
  return join(getLaxDir(), "kept-processes.json");
}

/** Every kept program on record; an unreadable file reads as none. */
export function listKeptProcesses(): KeptProcess[] {
  try {
    if (!existsSync(storePath())) return [];
    const raw: unknown = JSON.parse(readFileSync(storePath(), "utf-8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is KeptProcess =>
      !!r && typeof r === "object" && typeof (r as KeptProcess).key === "string"
      && typeof (r as KeptProcess).command === "string" && typeof (r as KeptProcess).cwd === "string");
  } catch {
    return []; // a corrupt store keeps nothing running rather than stopping boot
  }
}

function save(all: readonly KeptProcess[]): void {
  atomicWriteFileSync(storePath(), JSON.stringify(all, null, 2) + "\n");
}

/** Record a program to start again with LAX; `key` replaces that entry (a
 *  restart of a kept program). Returns the key. */
export function keepProcess(entry: Omit<KeptProcess, "key" | "keptAt">, key?: string): string {
  const k = key ?? `kp-${randomBytes(4).toString("hex")}`;
  const rest = listKeptProcesses().filter((p) => p.key !== k);
  save([...rest, { key: k, ...entry, keptAt: new Date().toISOString() }]);
  return k;
}

/** Stop keeping one: it will not start with LAX again. */
export function forgetKeptProcess(key: string): void {
  const all = listKeptProcesses();
  const rest = all.filter((p) => p.key !== key);
  if (rest.length !== all.length) save(rest);
}
