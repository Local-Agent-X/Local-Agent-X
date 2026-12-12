/**
 * The parent links Git Bash keeps and Windows loses.
 *
 * Git Bash (MSYS) runs a script by starting a new Windows process and letting
 * the old one exit, so the Windows table ends up with a child whose recorded
 * parent is already dead: `bash -c "npm run dev"` leaves the dev server under
 * a bash whose parent pid names nothing. Two things that walk the Windows
 * table then stop short of the processes they are looking for:
 *
 *   - "is this port held by a process the agent started" (tools/owned-listeners.ts):
 *     a build worker started its dev server with process_start, waited for it,
 *     and was refused its own 127.0.0.1:5173 four times (Shop Helper, 2026-11-28);
 *   - `taskkill /T` (process-tree-kill.ts): stopping that session killed two
 *     shells and left the server running and holding its port.
 *
 * MSYS knows the real parent of every process it started, and its own `ps`
 * prints it beside the Windows pid. This module reads that table and returns
 * the links as Windows pids. A dependency-free leaf (node only): the security
 * layer reaches it through owned-listeners.ts and may import nothing that
 * imports it back.
 *
 * One link MSYS cannot give: a shell started by a program that is not MSYS
 * (this server) which then replaces itself keeps its first Windows process as
 * a waiting stub with no recorded tie to what replaced it. The spawn seam
 * keeps that shell from replacing itself (KEEP_SHELL), so the pid the server
 * holds is the root MSYS reports.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PS_OPTS = { encoding: "utf-8" as const, timeout: 5000, windowsHide: true };

/** Appended to a command handed to Git Bash: with a command still to run
 *  after it, bash runs the last command of a script as a child instead of
 *  becoming it, and its exit status is passed on unchanged. */
export const KEEP_SHELL = "\nexit $?";

let psPath: string | null = null;

/** The Git Bash this server starts commands with. Its `ps` reads the table of
 *  that install; another install's processes are not in it. */
export function useMsysShell(bashPath: string): void {
  if (process.platform !== "win32") return;
  const dir = dirname(bashPath);
  psPath = [join(dir, "ps.exe"), join(dir, "..", "usr", "bin", "ps.exe")].find((p) => existsSync(p)) ?? null;
}

/** `ps -e`: `PID PPID PGID WINPID TTY UID STIME COMMAND`, the first three in
 *  MSYS's own numbering. Each process whose parent is also listed, as
 *  Windows pid → its parent's Windows pid. */
export function parseMsysPs(out: string): Map<number, number> {
  const rows: Array<{ pid: number; ppid: number; winpid: number }> = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*[A-Z]?\s*(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), winpid: Number(m[3]) });
  }
  const winpidOf = new Map(rows.map((r) => [r.pid, r.winpid]));
  const links = new Map<number, number>();
  for (const r of rows) {
    const parent = winpidOf.get(r.ppid);
    if (parent !== undefined && parent !== r.winpid) links.set(r.winpid, parent);
  }
  return links;
}

/** The live links, or none: no Git Bash in use, not Windows, or `ps` failed.
 *  No links is the table Windows already gives, never an error. */
export function msysParentLinks(): Map<number, number> {
  if (process.platform !== "win32" || psPath === null) return new Map();
  try {
    return parseMsysPs(execFileSync(psPath, ["-e"], PS_OPTS));
  } catch {
    return new Map();
  }
}

/** msysParentLinks without holding the server's thread while `ps` runs: on a
 *  loaded machine it took seconds, and a caller on the server's thread (the
 *  owned-port refresh, owned-listeners.ts) froze every request for that long. */
export async function msysParentLinksAsync(): Promise<Map<number, number>> {
  if (process.platform !== "win32" || psPath === null) return new Map();
  try {
    return parseMsysPs((await execFileAsync(psPath, ["-e"], PS_OPTS)).stdout);
  } catch {
    return new Map(); // as the synchronous read: no links is the table Windows already gives
  }
}

/** Every process that reaches `root` by these links. */
export function linkedDescendants(root: number, links: ReadonlyMap<number, number>): number[] {
  const found: number[] = [];
  for (const pid of links.keys()) {
    const seen = new Set<number>();
    for (let cur: number | undefined = pid; cur !== undefined && !seen.has(cur); cur = links.get(cur)) {
      if (cur === root && pid !== root) { found.push(pid); break; }
      seen.add(cur);
    }
  }
  return found;
}
