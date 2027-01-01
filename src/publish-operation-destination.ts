/**
 * Where a deploy or package publish goes, and whether the call's exit code says
 * that it got there. Read by publish-operation.ts; what an earlier publish left to
 * do is closed by it (tool-execution/publish-follow-ups-settle.ts).
 */
import { createHash } from "node:crypto";
import type { CommandPosition } from "./security/layer/shell-command-positions.js";

export interface PublishDestination {
  /** The same folder, command and options give the same id. A hash: an option can
   *  hold a token. */
  id: string;
  /** An exit code of 0 for the whole call proves this command ran and succeeded. */
  provenByExit: boolean;
}

// Options that change from one deploy to the next of the same place. Every other
// one counts: an unlisted option that picks a place (`--env staging`) must never
// make two places look like one.
const VARIES = new Set(["--commit-hash", "--commit-message", "--commit-dirty", "--message", "-m", "--token", "--otp"]);
const SWITCHES = new Set(["--yes", "-y", "--force", "--verbose", "--debug", "--silent", "--non-interactive"]);

function placeWords(argv: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].split("=")[0];
    if (SWITCHES.has(name)) continue;
    if (!VARIES.has(name)) { kept.push(argv[i]); continue; }
    if (argv[i] === name && argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) i++;
  }
  return kept;
}

/**
 * Does exit code 0 prove that the command at `index` succeeded? Not when its own
 * code is dropped (`deploy | tail`, `deploy; echo done`), when it may not have run
 * (`a || deploy`), when it was sent to the background, or when `!` turns it round.
 * A pipe keeps it under `set -o pipefail`.
 */
function provenByExit(positions: readonly CommandPosition[], index: number, command: string): boolean {
  const own = positions[index];
  if (own.depth > 0 || own.words.slice(0, own.at + 1).includes("!") || /(?:^|[^&])&\s*$/.test(command)) return false;
  const before = positions.slice(0, index);
  if ([...before, own].some((p) => p.join === "||" || p.join === "&")) return false;
  const pipefail = before.some((p) => p.depth === 0 && p.bin === "set" && p.words.includes("pipefail"));
  return positions.slice(index + 1).every((p) => p.join === "&&" || (pipefail && (p.join === "|" || p.join === "|&")));
}

/** `at`: the publishing command's word, past assignments and package runners. */
export function destinationOf(positions: readonly CommandPosition[], index: number, at: number, cwd: string, env: readonly string[], command: string): PublishDestination {
  const { words } = positions[index];
  const assigned = words.slice(0, at).filter((w) => /^[A-Za-z_]\w*\+?=/.test(w));
  const folder = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  const identity = JSON.stringify([folder, [...env].sort(), assigned, placeWords(words.slice(at))]);
  return { id: createHash("sha256").update(identity).digest("hex").slice(0, 24), provenByExit: provenByExit(positions, index, command) };
}
