// Canonical: the ONE per-family mapping from a create-class tool call to the
// resolved output path it will write. Two importers, one mapping:
// run-sandboxed.ts (task-artifact pre-stat) and audit-tool-call.ts
// (provenance recording) — extend it HERE, never fork a second
// tool→target-key table.

import { isAbsolute, resolve } from "node:path";
import { resolveAgentPath, sessionIdOf } from "../workspace/paths.js";
import { declaredPaths, pathSpecsForCall, TOOL_PATH_ARGS } from "../tool-registry.js";
import { positionsWithCwd } from "../security/layer/shell-delete-targets.js";
import { HTTP_CLIENTS } from "../security/layer/shell-loopback-clients.js";
import { enterPrelude } from "./shell-prelude.js";
import { chartOutPath } from "../tools/chart-tools.js";
import { addSlideOutPath } from "../tools/presentation-tools.js";

// Create-class tools — a SUCCESSFUL call means "a persistent file now exists
// at a caller-named path": every tool whose policy row declares a `write`
// path spec. Cheap membership gate: every other tool skips the task-artifact
// pre-stat entirely (that phase is on EVERY tool call). Membership is
// (tool, action)-conditional in createTargetPath below, by the same specs.
export const CREATE_CLASS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_PATH_ARGS).filter(([, specs]) => specs.some((spec) => spec.action === "write")).map(([name]) => name),
);

// The resolved output path a create-class call will write, or null when this
// (tool, action, args) combination creates nothing (e.g. spreadsheet read):
// the path the call's `write` spec names (the office families' specs are
// action-scoped, so a read action names none).
// PARITY RULE: resolve each tool's path EXACTLY as that tool's execute does —
// with sessionIdOf(args), the session the resolve phase stamps on every
// path-gated tool, so a registered session work root (auto-build chunk
// workers) anchors relative paths here as it does in the tool. A sessionless
// resolve enrolled a never-created workspace spelling and missed the real
// artifact. Two tools derive their output from the named path rather than
// writing it: create_chart (".png" appended) and presentation add_slide
// (`_slide_N.pptx` beside the original) — their exported derivations are the
// SAME functions the execute bodies call, so pre-stat and write land on one
// path. A presentation `edit` names no new file and creates nothing.
export function createTargetPath(toolName: string, args: Record<string, unknown>): string | null {
  const action = typeof args.action === "string" ? args.action : "";
  const sessionId = sessionIdOf(args);
  if (toolName === "create_chart") {
    return typeof args.file_path === "string" && args.file_path ? chartOutPath(args.file_path, sessionId) : null;
  }
  if (toolName === "presentation") {
    if (action === "edit") return null;
    if (action === "add_slide") {
      if (typeof args.file_path !== "string" || !args.file_path) return null;
      try { return addSlideOutPath(resolveAgentPath(args.file_path, sessionId), args.position); } catch { return null; }
    }
  }
  const spec = pathSpecsForCall(toolName, args).find((s) => s.action === "write");
  const raw = spec ? (declaredPaths(args, spec) ?? [])[0] : undefined;
  if (typeof raw !== "string" || !raw) return null;
  try { return resolveAgentPath(raw, sessionId); } catch { return null; }
}

// Every existing file a call's own path specs say it writes or edits, resolved
// as the tool resolves them: what the agent changed in place, by its own hand.
// The office families' specs are action-scoped, so a read action names none.
export function writtenPaths(toolName: string, args: Record<string, unknown>): string[] {
  const sessionId = sessionIdOf(args);
  const out: string[] = [];
  for (const spec of pathSpecsForCall(toolName, args)) {
    if (spec.action !== "write" && spec.action !== "edit") continue;
    for (const raw of declaredPaths(args, spec) ?? []) {
      try { out.push(resolveAgentPath(raw, sessionId)); } catch { /* unresolvable: nothing written there */ }
    }
  }
  return out;
}

// Only writes that TRUNCATE: what the file holds afterwards is this command's
// output. An append (`>>`) or a `touch` keeps whatever an earlier step of the
// line put at that path, which may be the user's bytes.
const WRITE_REDIRECTS: ReadonlySet<string> = new Set([">", ">|", "&>"]);
// Commands that only read, print or remove the paths they are given: naming
// the file cannot put anyone's bytes in it. Their own redirections are read
// above. A remove before the write leaves the write's bytes; one after leaves
// no file to enroll.
const PUTS_NO_BYTES_BINS: ReadonlySet<string> = new Set([
  "cat", "head", "tail", "less", "more", "wc", "grep", "egrep", "fgrep", "ls", "stat", "file",
  "md5sum", "sha1sum", "sha256sum", "test", "[", "echo", "printf", "rm", "unlink",
]);
const UNPLACEABLE = /[$`*?~{}]/;
// Programs whose output is bytes that already existed, here or at an address:
// readers and printers, their PowerShell names, and the HTTP clients.
const PRINTS_OR_FETCHES: ReadonlySet<string> = new Set([
  ...PUTS_NO_BYTES_BINS, ...HTTP_CLIENTS, "cd", "pwd", "type", "get-content", "gc", "select-string", "sls",
  "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "write-output", "write-host",
]);

/**
 * Does the command run a program that makes its own output: anything but
 * reading, printing or fetching bytes that already existed? What a command
 * like that prints is its own result (data-lineage/command-numbers.ts); what
 * `cat page.html` or `curl` prints is somebody else's. False for a line it
 * cannot place a program in.
 */
export function shellComputes(command: string, cwd: string): boolean {
  const entered = enterPrelude(command, cwd);
  if (entered) ({ command, cwd } = entered);
  return positionsWithCwd(command, cwd).some(({ position: p }) => !!p.bin && !PRINTS_OR_FETCHES.has(p.bin.toLowerCase()));
}

/**
 * The files a shell command can create, resolved: its truncating
 * output-redirection targets (`> setup.log`, `&> build.log`, `>&out`) and the
 * operands of a flag-free `tee`. The caller enrolls only those that did not
 * exist before the command ran and do after it succeeded — the shell
 * counterpart of the pre-stat above, so a script's own log is the agent's on
 * every OS, not only where a birth time proves it new (unnamed-delete-gate.ts).
 *
 * A target that is also a word of any other command in the line is left out,
 * since that command may act on the path too (`mv users.csv new.csv && cat
 * new.csv > new.csv`), unless the command only reads or prints it (`cat`,
 * `tail`, `grep`, `rm`, …: TB2 qemu-alpine-ssh's `… > console.log; cat
 * console.log`). Relative targets resolve where their command runs: `cwd`, or
 * the folder a `cd` the one cd rule can place entered (shell-delete-targets.ts
 * positionsWithCwd, the rule the delete proofs follow; TB2 extract-elf's `cd
 * /app && rm -f out.json && node extract.js > out.json`), and are left out
 * after a `cd` it cannot place; an expansion, glob, brace or `~` is left out
 * too. A file a program opens itself (`python gen.py` writing out.csv) is not
 * seen.
 */
export function shellCreateTargets(command: string, cwd: string): string[] {
  const entered = enterPrelude(command, cwd);
  if (entered) ({ command, cwd } = entered);
  const targets: Placed[] = [];
  const otherWords = new Set<string>();
  for (const { position: p, cwd: at } of positionsWithCwd(command, cwd)) {
    for (const r of p.redirections) {
      if (WRITE_REDIRECTS.has(r.op) || (r.op === ">&" && !/^(?:\d+|-)?$/.test(r.target))) targets.push({ t: r.target, at });
    }
    const operands = p.words.slice(p.at + 1);
    const creates = p.bin === "tee" && operands.every((w) => !w.startsWith("-"));
    if (creates) targets.push(...operands.map((t) => ({ t, at })));
    if (PUTS_NO_BYTES_BINS.has(p.bin)) continue;
    for (const w of creates ? p.words.slice(0, p.at + 1) : p.words) otherWords.add(w);
  }
  return placed(targets, (t) => otherWords.has(t) || t.startsWith("/dev/"));
}

/** A path as written and the folder its command runs in (null: unplaceable). */
interface Placed { t: string; at: string | null | undefined }

function placed(targets: Placed[], skip: (t: string) => boolean): string[] {
  const out: string[] = [];
  for (const { t, at } of targets) {
    if (!t || UNPLACEABLE.test(t) || skip(t)) continue;
    if (!isAbsolute(t) && !at) continue;
    const abs = resolve(at ?? "", t);
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

/** The folders a shell command's `mkdir`s name, resolved as shellCreateTargets
 *  resolves its files. The caller enrolls those absent before the command and
 *  folders after it. What else the line puts in them is not trusted here: the
 *  delete proof reads their contents (agent-made-folder.ts). TB2
 *  git-multibranch, 2026-10-29: `mkdir -p /var/www/gitproject/main
 *  /var/www/gitproject/dev`, filled by the agent's own git hook. */
export function shellMkdirTargets(command: string, cwd: string): string[] {
  const entered = enterPrelude(command, cwd);
  if (entered) ({ command, cwd } = entered);
  const targets: Placed[] = [];
  for (const { position: p, cwd: at } of positionsWithCwd(command, cwd)) {
    if (p.bin !== "mkdir") continue;
    const args = p.words.slice(p.at + 1);
    for (const [i, w] of args.entries()) {
      if (w.startsWith("-") || args[i - 1] === "-m" || args[i - 1] === "--mode") continue;
      targets.push({ t: w.replace(/[\\/]+$/, ""), at });
    }
  }
  return placed(targets, () => false);
}

/** Every operand a shell command names, resolved the same way: a program's
 *  output folder is usually one of its arguments (`python compress.py in
 *  /tmp/out`, `git clone url dest`). The caller keeps only those absent before
 *  the command and folders after it, so naming a path that already exists, or
 *  one the command never makes, enrolls nothing. Flags are not paths. */
export function shellNamedPaths(command: string, cwd: string): string[] {
  const entered = enterPrelude(command, cwd);
  if (entered) ({ command, cwd } = entered);
  const words = positionsWithCwd(command, cwd).flatMap(({ position: p, cwd: at }) =>
    p.words.slice(p.at + 1).filter((w) => !w.startsWith("-")).map((w) => ({ t: w.replace(/[\\/]+$/, ""), at })));
  return placed(words, () => false);
}

/** Where the command's programs run: `cwd`, or the folder its leading `cd`
 *  enters. A program that makes a folder it was not told the name of
 *  (`apt-get source pmars` → pmars-0.9.4, `git clone url` → the repo) makes
 *  it here. */
export function shellRunDir(command: string, cwd: string): string {
  return enterPrelude(command, cwd)?.cwd ?? cwd;
}
