/**
 * The machine facts kept between runs, in <data dir>/machine-facts.json:
 * the last probe, and every way this machine has stopped a command, with
 * what that means for the next plan.
 *
 * What one build learned about the computer used to stay in that build's
 * spec/build-state.md, so the next project met the same wall: Smart App
 * Control blocked label-check-sol's native parser on 2026-11-25 and
 * pc-lights' native probe on 2026-12-06, and pc-lights never knew. A
 * refusal recorded here reaches every later chat, build and worker.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { getLaxDir } from "../lax-data-dir.js";
import type { ProbedFacts } from "./probe.js";

export interface SeenRefusal {
  /** What stopped it, as the refusal matcher names it; the record's key. */
  what: string;
  /** What that means for a plan, when the matcher knows. */
  advice?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** The latest command it stopped, shortened, home folder as ~. */
  example: string;
}

export interface MachineFactsFile {
  probed?: ProbedFacts;
  seen: SeenRefusal[];
}

const MAX_SEEN = 20;
const MAX_EXAMPLE = 120;

export function machineFactsPath(dir: string = getLaxDir()): string {
  return join(dir, "machine-facts.json");
}

export function readMachineFacts(path: string = machineFactsPath()): MachineFactsFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MachineFactsFile>;
    return { probed: parsed.probed, seen: Array.isArray(parsed.seen) ? parsed.seen : [] };
  } catch {
    return { seen: [] }; // no file yet, or unreadable: nothing known
  }
}

export function writeMachineFacts(facts: MachineFactsFile, path: string = machineFactsPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(facts, null, 2));
  renameSync(tmp, path);
}

/** A command as an example: one line, short, the home folder as ~ (no user name). */
export function exampleOf(command: string, home: string = homedir()): string {
  let s = command.replace(/\s+/g, " ").trim();
  if (home) {
    for (const h of [home, home.replace(/\\/g, "/")]) s = s.split(h).join("~");
  }
  return s.length > MAX_EXAMPLE ? `${s.slice(0, MAX_EXAMPLE - 1)}…` : s;
}

/** Fold one refusal into the record: count it, keep its latest example. */
export function withRefusal(
  facts: MachineFactsFile,
  refusal: { what: string; advice?: string; command: string },
  now: Date = new Date(),
): MachineFactsFile {
  const at = now.toISOString();
  const example = exampleOf(refusal.command);
  const prior = facts.seen.find((s) => s.what === refusal.what);
  const entry: SeenRefusal = prior
    ? { ...prior, count: prior.count + 1, lastSeen: at, example, ...(refusal.advice ? { advice: refusal.advice } : {}) }
    : { what: refusal.what, ...(refusal.advice ? { advice: refusal.advice } : {}), count: 1, firstSeen: at, lastSeen: at, example };
  const rest = facts.seen.filter((s) => s.what !== refusal.what);
  const seen = [entry, ...rest].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, MAX_SEEN);
  return { ...facts, seen };
}
