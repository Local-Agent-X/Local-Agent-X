/**
 * Start the kept programs (kept-processes.ts) as the app comes up, through the
 * one spawn path process_start uses (startSession: the shell policy, the cage,
 * the owned-port tracking that lets the agent and the in-app browser reach
 * what they serve). Called once by the background-job wiring at boot.
 *
 * One that cannot start (its folder is gone, the shell policy now refuses it,
 * a secret it names is missing) is logged and stays on record: process_list
 * shows it, and the user decides whether to stop keeping it.
 */
import { existsSync } from "node:fs";
import { awaitCageReady } from "./caged-spawn.js";
import { listKeptProcesses, type KeptProcess } from "./kept-processes.js";
import { startSession } from "./process-session.js";
import { recordKept } from "./process-ledger.js";
import { resolveSecretEnv } from "./shell-secret-env.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tools.kept-processes");

/** Start one kept program as a session that carries its key. */
export async function startKeptProcess(entry: KeptProcess): Promise<{ sessionId: string } | { error: string }> {
  if (entry.cwd && !existsSync(entry.cwd)) return { error: `its folder ${entry.cwd} is gone` };
  await awaitCageReady();
  let secrets;
  if (entry.secretEnv && Object.keys(entry.secretEnv).length > 0) {
    const resolved = resolveSecretEnv(entry.secretEnv, entry.command);
    if ("refusal" in resolved) return { error: resolved.refusal };
    secrets = { names: entry.secretEnv, resolved };
  }
  const res = startSession(entry.command, entry.cwd || undefined, entry.env, undefined, secrets);
  if ("error" in res) return { error: res.error };
  res.session.keptAs = entry.key;
  recordKept(res.session.sessionId);
  return { sessionId: res.session.sessionId };
}

/** Start every kept program once; returns how many started. Never throws. */
export async function relaunchKeptProcesses(start: (entry: KeptProcess) => Promise<{ sessionId: string } | { error: string }> = startKeptProcess): Promise<number> {
  let started = 0;
  for (const entry of listKeptProcesses()) {
    try {
      const res = await start(entry);
      if ("error" in res) logger.warn(`kept program ${entry.key} did not start: ${res.error} (${entry.command.slice(0, 80)})`);
      else { started++; logger.info(`kept program ${entry.key} started as ${res.sessionId}: ${entry.command.slice(0, 80)}`); }
    } catch (e) {
      logger.warn(`kept program ${entry.key} did not start: ${(e as Error).message}`);
    }
  }
  return started;
}
