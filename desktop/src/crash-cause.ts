// How a desktop run that never quit came to its end, in the crash report's
// words: what the exit code the server read says, how much memory was left,
// and whether the computer itself went down.
//
// Each line states a reading. An exit code nobody here knows is given as the
// number it is.
import type { DesktopExit, MemorySample } from "./contract/desktop-exit.js";

const KILLED = "another program ended it (Task Manager, taskkill, Stop-Process or a script). It did not crash";
const NO_MEMORY = "Windows refused it memory";

/** Exit codes of a run that did not quit. A run that exits by itself, with
 *  any code, is marked clean and never reaches a report (crash-report.ts), so
 *  1 here is TerminateProcess from outside. */
const EXIT_CODES: Record<number, string> = {
  0x1: KILLED, // taskkill /F, Task Manager, Node's process.kill
  0xffffffff: KILLED, // PowerShell's Stop-Process
  0x40010004: "Windows ended it while signing out or shutting down",
  0xc000013a: "its console was closed, or it was sent Ctrl+C",
  0xc0000005: "it crashed: it touched memory that was not its own",
  0xc0000374: "it crashed: its memory was corrupted",
  0xc0000409: "it crashed: it stopped itself on an internal error",
  0x80000003: "it crashed: it stopped itself on an internal check",
  0xe0000008: "it ran out of memory (Chromium ends itself with this code)",
  0xc0000017: NO_MEMORY,
  0xc000012d: `${NO_MEMORY}: the RAM and page file were all promised to programs`,
};

const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

function memoryLine(memory: MemorySample[]): string | null {
  if (memory.length === 0) return null;
  const last = memory[memory.length - 1];
  const lowest = (of: (m: MemorySample) => number): string => gb(Math.min(...memory.map(of)));
  const ram = `${gb(last.freeRam)} of RAM free (lowest ${lowest((m) => m.freeRam)})`;
  const commit = last.freeCommit === null || last.commitLimit === null ? ""
    : `, and ${gb(last.freeCommit)} left of the ${gb(last.commitLimit)} of RAM and page file programs can be promised (lowest ${lowest((m) => m.freeCommit ?? Infinity)})`;
  return `Memory at the last reading, ${last.at}: ${ram}${commit}. Lowest is since ${memory[0].at}.`;
}

export function describeEnd(a: { exit: DesktopExit | null; startedAt: string; bootedAt: Date }): string[] {
  if (a.exit) {
    const { exitCode, noticedAt, memory } = a.exit;
    const hex = exitCode === null ? "" : `0x${exitCode.toString(16)}`;
    const code = exitCode === null ? "Its exit code could not be read."
      : `Exit code ${hex}: ${EXIT_CODES[exitCode] ?? "not one this report can explain"}.`;
    return [`The server saw it gone at ${noticedAt}.`, code, ...[memoryLine(memory)].filter((l) => l !== null)];
  }
  if (a.bootedAt.getTime() > Date.parse(a.startedAt)) {
    return [`The computer started again at ${a.bootedAt.toISOString()}, after this run began, and the run ended with it or before it.`];
  }
  return ["Not recorded: the server that would have read its exit code ended with it, or before it."];
}
