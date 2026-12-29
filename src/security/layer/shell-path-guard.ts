import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import { isTaskArtifact } from "../../data-lineage/task-artifacts.js";
import type { FileAccessMode, InlineEvalPolicy } from "./types.js";
import { evaluateFileAccess } from "./file-access.js";
import { evaluateShellCommand } from "./shell-policy.js";
import { detectScriptWrite } from "./shell-detectors.js";
import { inPlaceEditOperands } from "./shell-in-place-edit.js";
import {
  cmdletPath, execBasename, isShellReparseFlag, maskQuotedRedirects, resolveRealArgv0Index, splitShellSegments, tokenizeCommand,
} from "./shell-lex.js";
import { detectControlFileMutation, detectLockedBaselineMutation, detectProtectedEngineMutation, shellMutationTargets } from "./shell-mutation-guard.js";
import { positionsWithCwd, shellDeletes } from "./shell-delete-targets.js";
import { textOperands } from "./text-operands.js";
import { readCEscapes } from "./shell-escape-decode.js";
import { DOS_SWITCH, dosSwitchBlockReason } from "./dos-switch.js";
import type { CommandedShell } from "./commanded-shell.js";

// ── Best-effort shell file-access confinement (defense in depth) ──
//
// The dedicated file tools (read/write/edit, spreadsheet, document, …) are
// confined to the file-access mode by routing every caller path through
// evaluateFileAccess. bash is the hole: it can `cat`/`type`/redirect to any file
// the OS user can reach, regardless of the mode. The SOUND fix is OS-level process
// confinement (Linux Landlock/bubblewrap, macOS sandbox-exec) so the kernel — not
// a parser — limits what bash sees; that is the planned POSIX hard-wall. Windows
// has no cheap native jail, so this guard makes bash OBEY THE MODE there today.
//
// It is explicitly BEST-EFFORT, not a hard wall: it reads the command string,
// extracts path-shaped tokens via the canonical quote-aware lexer (shell-lex), and
// asks the SAME evaluateFileAccess gate the file tools use whether each is inside
// the approved roots. It rejects the realistic escapes: an absolute or ~-expanded
// path, a `..` climb, a redirect target outside the boundary — including one GLUED
// to the command word (`cat</etc/shadow`) or hidden inside a re-parsed `bash -c "…"`
// body, which it finds through the SAME argv[0] resolution the egress scans use
// (shell-lex resolveRealArgv0Index) so a command-modifier wrapper — `env bash -c`,
// `timeout 5 sh -c`, `xargs -I{} sh -c`, stacked — cannot shift the shell out of
// argv[0] and leave the body opaque. It CANNOT see a runtime-only path (`$VAR`,
// `$(...)`): when the spawn is UNCONFINED, shell-policy blocks command substitution,
// chaining, and `${}`, so those are mostly closed upstream; under a CONFINED backend
// those rules stand down and the kernel cage is the wall. File tools = the real wall.
//
// Single source of truth: the per-path decision is evaluateFileAccess — the
// exact gate the file tools use — so the mode means the same thing everywhere.

export interface ShellPathGuardCtx {
  workspace: string;
  fileAccessMode: FileAccessMode;
  // Inline-eval (R4-11/R4-13) policy — independent of fileAccessMode. Optional
  // so callers that omit it fail SAFE: an unset policy refuses inline-eval.
  inlineEvalPolicy?: InlineEvalPolicy;
  // EFFECTIVE OS-level confinement of the spawn being vetted — callers derive it
  // from getSandboxStatus().confined (false when a guarded selection FELL BACK to
  // host). Gates ONLY evaluateShellCommand's structural string heuristics
  // (substitution/separators/script-write/interpreter-escape/inline-eval
  // -form); egress, rm, denylist, and file-access rules ignore it. Optional so
  // callers that omit it fail SAFE (treated as unconfined → every rule applies).
  sandboxConfined?: boolean;
  allowedPathCheck: (realPath: string, sessionId?: string) => boolean;
  sessionId?: string;
  // A chat turn the owner is commanding (commanded-shell.ts). The path checks
  // below ignore it: LAX's engine and control files stay out of every turn's reach.
  commanded?: CommandedShell;
}

// Device sinks that are always fine as a target, both platforms — a redirect to
// /dev/null must not read as "escaping the workspace".
export const BENIGN_PATHS = new Set([
  "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/zero", "/dev/tty",
  "nul", "con", "/dev/fd/1", "/dev/fd/2",
]);

// Commands whose ARGUMENTS use the DOS `/SWITCH` form. On win32 isAbsolute("/Y")
// is TRUE, so without this shield a bare switch reads as a root-anchored path and
// false-BLOCKS an ordinary in-workspace command. Every verb here is switch-ONLY in
// the shapes we care about: a lone `/X` operand is never a path anyone means.
//
// DO NOT add a verb that takes a PATH operand — `copy`, `del`, `dir`, `erase`,
// `move`, `rd`, `rmdir`, `start`, `timeout`. They were added once (2026-07-27) to
// stop `cmd /c "copy /Y a.txt b.txt"` false-blocking, and it opened a real hole:
// this box ships git-bash, so those names ALSO resolve to coreutils, where the
// operand is a genuine path. `dir /c` then listed the entire C: drive and
// `rmdir /tmp` sailed past (neither is in MUTATOR_ALL_OPERANDS, so nothing
// downstream catches them). One `/segment` is the whole disclosure surface —
// `/etc`, `/root`, `/home`, `/c` are all one segment. `cmd /c "copy /Y …"` stays
// false-blocked; that is a PRE-EXISTING limitation (it false-blocks at top level
// too, with or without this shield) and the safe direction to be wrong in.
// `find` is NOT here for the same reason: git-bash's coreutils `find` takes a path
// operand, and `find /c -name '*.env' -exec cat {} +` reads the whole drive. That
// costs us `find /V "x" file` (the DOS spelling), which now false-blocks — the same
// trade, in the same safe direction, as the nine above.
const WINDOWS_SLASH_SWITCH_COMMANDS = new Set([
  "attrib", "cmd", "findstr", "icacls", "reg", "robocopy", "taskkill", "tasklist", "where", "xcopy",
]);

// There is deliberately NO second table shielding those verbs inside a re-parsed
// `cmd /c` body. That was tried (2026-07-27) to restore `cmd /c "del /q out.txt"`,
// which HEAD allowed and the re-parse regressed. It rested on "inside a cmd body
// every `/X` is a switch" — and cmd.exe MOVE breaks it: `move /Zqx z` performs a
// path lookup rather than a switch parse, so `cmd /c "move /Users x"` reached
// C:\Users. A rule whose safety depends on per-builtin cmd.exe parsing quirks
// cannot be reviewed or kept true, and it buys little here: the agent shell
// resolves to Git Bash first, where MSYS mangles `cmd /c` and the body never runs
// at all. The cost of leaving it out is a FALSE BLOCK on `cmd /c "<dos verb>
// /SWITCH"` — the safe direction, and pinned in the tokenizer suite.

// A shell's re-parsed `-c`/`/c` body is ONE opaque token no path test sees into,
// and nothing upstream looks inside either: shell-rules' INTERP_EVAL_FLAGS
// deliberately EXCLUDES these shells (`-c` is their normal form, not an eval
// escape) and detectInterpreterEscape covers only perl/ruby/php. So
// extractPathTokens re-lexes the body itself (isShellReparseFlag, shell-lex),
// nesting this deep — `bash -c "sh -c '…'"` is one keystroke from the base escape
// — and stopping there so the walk stays bounded.
const MAX_REPARSE_DEPTH = 2;

interface PathToken {
  path: string;
  action: "read" | "write"; // redirect targets gate as writes; everything else as reads
  /** The top-level segment the token came from (absent inside a re-parsed
   *  `bash -c` body), so a relative path can be placed after a `cd`. */
  segment?: number;
}

/**
 * The command's path tokens, a relative one resolved from the folder its
 * command runs in: `cd <project> && ls ../src` reads <project>/../src, not
 * <workspace>/../src, which refused it as outside the workspace (2026-11-13).
 * Placement is positionsWithCwd's, the one the delete rules use: a `cd` it
 * cannot place, or one a `;` follows, leaves the token as before, relative to
 * the workspace. Placing also tightens: `cd /etc && cat passwd` now reads
 * /etc/passwd, which it is, instead of <workspace>/passwd.
 */
function placedPathTokens(command: string, workspace: string): PathToken[] {
  const tokens = extractPathTokens(command);
  if (!tokens.some((t) => t.segment !== undefined && !isAbsolute(t.path))) return tokens;
  const cwdOf = new Map<number, string>();
  for (const { position, cwd } of positionsWithCwd(command, workspace)) {
    if (position.depth === 0 && !cwdOf.has(position.segment) && typeof cwd === "string") cwdOf.set(position.segment, cwd);
  }
  return tokens.map((t) => {
    const cwd = t.segment === undefined ? undefined : cwdOf.get(t.segment);
    return cwd && !isAbsolute(t.path) ? { ...t, path: resolve(cwd, t.path) } : t;
  });
}

/**
 * Confine a bash command to the file-access mode, best-effort. Returns the first
 * out-of-boundary path as a block, else allows. Unrestricted mode is a no-op
 * (evaluateFileAccess already allows reads anywhere).
 */
export function evaluateShellPaths(command: string, ctx: ShellPathGuardCtx): SecurityDecision {
  if (ctx.fileAccessMode === "unrestricted") {
    return { allowed: true, reason: "Unrestricted mode — shell paths not confined" };
  }
  let switchReason: string | null = null;
  for (const tok of placedPathTokens(command, ctx.workspace)) {
    const decision = evaluateFileAccess(
      ctx.workspace, ctx.fileAccessMode, ctx.allowedPathCheck, tok.action, tok.path, ctx.sessionId,
    );
    if (!decision.allowed) {
      // A switch-shaped token is reported as such only when nothing else is outside.
      const asSwitch = dosSwitchBlockReason(tok.path, ctx.fileAccessMode);
      if (asSwitch) { switchReason ??= asSwitch; continue; }
      return {
        allowed: false,
        reason: `Blocked: shell command touches "${tok.path}" outside the ${ctx.fileAccessMode} file-access boundary. ${decision.reason}`,
        userHint: USER_HINTS.fileSystem,
      };
    }
  }
  if (switchReason) return { allowed: false, reason: switchReason, userHint: USER_HINTS.commandShell };
  return { allowed: true, reason: "Shell paths within file-access boundary" };
}

/**
 * detectScriptWrite sends a shell file edit (`sed -i`, a heredoc into a file)
 * to the write/edit tools. When those tools would refuse the same target, the
 * redirect is a dead end: on Terminal-Bench (nginx-request-logging,
 * 2026-10-19) the model went back and forth between the two refusals for
 * /etc/nginx and gave up. The target's real refusal is reported instead.
 *
 * Only what the edit writes is judged: a redirect's target, or the operand of
 * an in-place editor. A path the command merely reads is not the edit's
 * target: `sed -i … schema.sql; … psql -f /w/schema.sql` was refused as "this
 * shell edit targets /w/schema.sql … no way around it", when the edit tool
 * takes the real file (2026-11-01).
 */
function redirectOrTargetRefusal(command: string, decision: SecurityDecision, ctx: ShellPathGuardCtx): SecurityDecision {
  if (decision.reason !== detectScriptWrite(command)) return decision;
  const redirects = placedPathTokens(command, ctx.workspace).filter((tok) => tok.action === "write").map((tok) => tok.path);
  for (const target of [...redirects, ...placedInPlaceEditTargets(command, ctx.workspace)]) {
    const write = evaluateFileAccess(ctx.workspace, ctx.fileAccessMode, ctx.allowedPathCheck, "write", target, ctx.sessionId);
    if (!write.allowed) {
      return {
        allowed: false,
        reason: `Blocked: this shell edit targets "${target}", and the write/edit tools refuse that path too, so they are no way around it. ${write.reason}`,
        userHint: USER_HINTS.fileSystem,
      };
    }
  }
  return decision;
}

/**
 * The files an in-place editor would rewrite, each placed in the folder its
 * command runs in. Read from the editor's own operands, not from the command's
 * path-shaped words: after `cd /etc`, `sed -i … hosts` names a file that looks
 * like no path at all, and its refusal went back to the dead-end redirect. A
 * folder the `cd` rule cannot place leaves the file as written, relative to
 * the workspace, as before.
 */
function placedInPlaceEditTargets(command: string, workspace: string): string[] {
  return positionsWithCwd(command, workspace).flatMap(({ position, cwd }) =>
    inPlaceEditOperands(position).map((operand) => {
      const file = expandTilde(operand);
      return typeof cwd === "string" && !isAbsolute(file) ? resolve(cwd, file) : file;
    }));
}

/**
 * Single two-step gate for ANY bash-spawning path: (1) command-shape vetting
 * (denylist / obfuscation / metachars) via evaluateShellCommand, then (2)
 * file-access confinement via evaluateShellPaths. bash (layer-core) AND the
 * shell-class dispatch (kernel-class-policy → process_start/process_restart) BOTH
 * call this, so they get IDENTICAL confinement — `process_start` no longer skips
 * the boundary bash obeys (round-3 finding C3-3). First failing decision wins.
 */
export function evaluateShellCommandAndPaths(command: string, ctx: ShellPathGuardCtx): SecurityDecision {
  // Thread the inline-eval policy + workspace into the command scan so the
  // R4-11/R4-13 inline-eval interpreter-escape refusal gates on its own policy (NOT
  // the file-access mode) and resolves the rename-escape path against the workspace
  // tree. Unset policy → "refuse" (fail safe). This is the canonical seam; the
  // redundant secondary scan in process-session runs AFTER it. ctx.sandboxConfined
  // rides through so the structural heuristics stand down under a confined backend.
  const cmdDecision = evaluateShellCommand(command, ctx.inlineEvalPolicy ?? "refuse", ctx.workspace, ctx.fileAccessMode, undefined, ctx.sandboxConfined, ctx.commanded);
  if (!cmdDecision.allowed) return redirectOrTargetRefusal(command, cmdDecision, ctx);
  // ALWAYS-ON (mode-independent) self-brick guard: refuse a shell command that
  // would DELETE or OVERWRITE the platform's own protected engine source. The
  // write/edit/delete_file tools are already gated by protected-files
  // (resolve-tool.ts), but bash was NOT — so `rm -rf <repo>/src/security` bricked
  // the engine even in unrestricted mode. Same authority (isProtectedFile).
  const engine = detectProtectedEngineMutation(command);
  if (engine) return { allowed: false, reason: engine, userHint: USER_HINTS.secrets };
  // ALWAYS-ON (mode-independent) control-file lock: the file tools refuse to
  // rewrite the data dir's security switches in every mode (file-access.ts),
  // and so does the shell. Same authority (isLaxControlFile).
  const control = detectControlFileMutation(command);
  if (control) return { allowed: false, reason: control, userHint: USER_HINTS.policy };
  // ALWAYS-ON (mode-independent) scaffold-baseline lock: the write/edit tools
  // reject clobbering a harness-generated app skeleton (write-guard.ts), but bash
  // could redirect/cp/mv/rm over the same file. Same manifest is the authority.
  const baseline = detectLockedBaselineMutation(command, ctx.workspace);
  if (baseline) return { allowed: false, reason: baseline, userHint: USER_HINTS.commandShell };
  // ALWAYS-ON (mode-independent, INCLUDING unrestricted) task-artifact delete
  // guard: a file the agent itself CREATED this task must not be hard-deleted
  // from the shell — delete_file routes it to the recoverable task trash. See
  // detectTaskArtifactDelete for scope and best-effort posture.
  const artifact = detectTaskArtifactDelete(command, ctx);
  if (artifact) return { allowed: false, reason: artifact, userHint: USER_HINTS.commandShell };
  const floor = shellWriteFloorRefusal(command, ctx);
  if (floor) return floor;
  return evaluateShellPaths(command, ctx);
}

/**
 * ALWAYS-ON: every file a shell command would write or delete is judged by the
 * same decision the write/edit tools get (evaluateFileAccess, action "write").
 * evaluateShellPaths stands down in unrestricted mode, which left the shell
 * without the floors unrestricted mode keeps for the file tools: a system
 * directory, and anywhere outside the user's home. `cat > C:/Windows/…/hosts
 * <<'EOF'` passed the security layer while `write` to the same path was refused
 * (found 2026-11-12). Absolute targets only, from the one walk the other
 * mutation locks read (shellMutationTargets); a relative target lands under the
 * agent's cwd, which the mode already permits. No new rule: a path the file
 * tools may write, the shell may too.
 *
 * The walk errs toward seeing too many writes, which the other locks can
 * afford (they match a few exact paths) and this one cannot (it judges every
 * target). A replay of 2,933 recorded commands (2026-11-13) found these
 * misreadings, each handled here: a quoted `>` (`sed 's/x/<L>/g'`, `node -e
 * "a=>b"`) is masked before the walk; a target the tokenizer read past, or a
 * subshell's closing paren, is cut back to the path (pathTheTargetNames); and
 * git's own config, which `git remote set-url` writes and the shell may change
 * in every other mode, is not a file write. After them the replay refused none.
 */
function shellWriteFloorRefusal(command: string, ctx: ShellPathGuardCtx): SecurityDecision | null {
  // The agent's shell is bash on every platform (Git Bash on Windows), so `\"`
  // inside a double-quoted program does not close it.
  for (const target of shellMutationTargets(maskQuotedRedirects(command, { posixEscapes: true }))) {
    if (target.verb === "git") continue;
    const path = pathTheTargetNames(target.path);
    const verb = target.verb;
    if (BENIGN_PATHS.has(path.toLowerCase())) continue;
    const write = evaluateFileAccess(ctx.workspace, ctx.fileAccessMode, ctx.allowedPathCheck, "write", path, ctx.sessionId);
    if (!write.allowed) {
      return {
        allowed: false,
        reason: `Blocked: '${verb}' would write "${path}", which the write/edit tools refuse too. ${write.reason}`,
        userHint: write.userHint ?? USER_HINTS.fileSystem,
      };
    }
  }
  return null;
}

/** The path a redirect names, from a word the lexer may have read past it.
 *  The shared tokenizer reads no backslash escapes, so an escaped quote can
 *  carry the rest of the line into the target (`/dev/null | sed -E "…`); no
 *  file name holds a shell operator after a space, so the target ends there.
 *  Then the `)` that closes a subshell comes off (`/dev/null)` of `(ls
 *  2>/dev/null)`); a path's own balanced parens (`Program Files (x86)`) stay. */
function pathTheTargetNames(path: string): string {
  let p = path.split(/\s+(?:\|\|?|&&|;)(?:\s|$)|;\s/)[0].trimEnd();
  while (p.endsWith(")") && p.split("(").length < p.split(")").length) p = p.slice(0, -1);
  return p;
}

// ── ALWAYS-ON task-artifact delete guard (mode-independent) ──
//
// The per-session registry (data-lineage/task-artifacts.ts) records the files
// the agent itself CREATED via create-class tools. delete_file routes those to
// a recoverable task trash, but shell-policy's mode-aware rm rules left two
// hard-delete holes for them: unrestricted mode allows flagged `rm -rf`, and a
// bare `rm file` passes in EVERY mode. This rule closes both — in ALL
// file-access modes — for every shell delete, and points at the recoverable
// path instead. It changes NOTHING about shell-policy's mode rules:
// a non-artifact target still gets exactly the behavior it had.
//
// Posture matches the rest of this file: no session → no registry → inert;
// the deletes come from the one delete extractor (shell-delete-targets.ts), so
// every verb (rm, unlink, shred, rmdir, del, erase, Remove-Item and its
// aliases), every wrapper and every `bash -c` body counts here exactly as it
// does for the delete gates; the SAME ~/relative resolution the path tokens
// above get; and never throw — a glob or $VAR target is a runtime-only shape
// this parser cannot see (the documented best-effort limit above; the
// verification pass is the backstop), and an unresolvable token simply
// doesn't match.
//
// Two lexical refinements, both erring in the SAFE direction:
//  • An in-command `cd` (`pushd`, `Set-Location`, …) moves the shell's cwd, so
//    a RELATIVE operand after it may no longer resolve at the workspace — `cd
//    out && rm report.md` names out/report.md, and anchoring it at the
//    workspace false-denied a basename-colliding USER file. The extractor
//    places a cd it can (`cd ./out &&`) and the operand is checked there; after
//    one it cannot place, relative operands are SKIPPED (absolute and ~
//    spellings still check). False-negative direction, accepted: this rule is
//    the belt — the registry + delete_file routing remain the primary
//    protection. A cd inside a `bash -c` body moves only that body.
//  • Bash expands an unquoted brace group BEFORE the filesystem ever sees the
//    path, so `rm report.md{,}` / `rm {report,notes}.md` name a registered
//    file with no verbatim spelling in any token — the cheapest purely-lexical
//    bypass. A SINGLE-LEVEL comma/empty group is expanded lexically and every
//    expansion checked; nested/multiple groups stay out of scope alongside the
//    glob/$VAR posture above.
function detectTaskArtifactDelete(command: string, ctx: ShellPathGuardCtx): string | null {
  if (!ctx.sessionId) return null;
  for (const del of shellDeletes(command, ctx.workspace)) {
    for (const raw of del.targets) {
      try {
        // Tokens arrive quote-stripped; expand a single-level brace group the
        // way bash would (verbatim spelling kept too — a QUOTED brace is
        // literal, and the quotes are gone by now), then ~ as bash would, and
        // anchor a relative operand where the delete runs — the registry
        // realpath+inode matches, so symlinked/case-variant spellings of a
        // recorded file resolve to the same identity.
        for (const spelling of expandBraces(raw)) {
          const operand = expandTilde(spelling);
          if (!isAbsolute(operand) && !del.cwd) continue; // cwd ambiguity — skip, don't guess
          if (isTaskArtifact(ctx.sessionId, resolve(del.cwd ?? ctx.workspace, operand))) {
            return `Blocked: \`${del.bin}\` targets "${raw}" — this file is a work product of the current task — use delete_file (recoverable) instead.`;
          }
        }
      } catch { /* best-effort: an unresolvable token just doesn't match */ }
    }
  }
  return null;
}

// Lexical SINGLE-LEVEL brace expansion: one non-nested `{…}` group whose body
// holds a comma (`{a,b}.md`, `f{,}` — bash expands `{a}` literally, so a
// comma-less body stays verbatim). Nested or multiple groups fail the match
// and pass through verbatim — out of scope by the posture above. The verbatim
// token is always kept: quoting would have made the braces literal, and the
// lexer stripped the quotes before this point.
function expandBraces(token: string): string[] {
  const m = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(token);
  if (!m || !m[2].includes(",")) return [token];
  return [token, ...m[2].split(",").map((alt) => m[1] + alt + m[3])];
}

// Pull the file-path-shaped arguments out of a command, via the canonical shell-lex
// primitives: splitShellSegments (quote-aware split on | ; && || & newline — a glued
// separator like `/dev/null;` can no longer contaminate a token), tokenizeCommand (a
// quoted span is ONE quote-stripped token, so a quoted path with spaces arrives
// intact) and resolveRealArgv0Index (the shell behind a wrapper). Conservative by
// intent: pure flags and non-path tokens are skipped, and so is each segment's
// command position — but ONLY when it holds no redirect operator, because that same
// segment split puts a glued `cat</etc/shadow` in command position, where a blanket
// skip hid it from the glued handling below. Plain relative paths are kept
// implicitly: they resolve under the project root, which evaluateFileAccess allows.
// Only tokens that could land OUTSIDE the boundary are emitted; `depth` bounds the
// nested re-lex (start at 0).
function extractPathTokens(command: string, depth = 0): PathToken[] {
  const out: PathToken[] = [];
  for (const [segIndex, segment] of splitShellSegments(command).entries()) {
    const words = tokenizeCommand(segment);
    if (!words.length) continue;
    const at = depth === 0 ? { segment: segIndex } : {};
    // TWO verbs, deliberately: the DOS-switch shield keys on the LITERAL head
    // (`timeout /t 5` is the DOS builtin, not the POSIX wrapper of that name), while
    // the re-parse keys on the RESOLVED argv[0] — any command-modifier wrapper
    // (`env`/`timeout`/`nice`/`xargs`/`nohup`/`stdbuf`/…, stackable) shifts the shell
    // off index 0 and would otherwise leave its `-c` body opaque.
    const headVerb = execBasename(words[0]);
    const argv0Index = resolveRealArgv0Index(words) ?? 0;
    const shellVerb = execBasename(words[argv0Index]);
    // Words the command reads as text are not files (text-operands.ts).
    const text = textOperands(words, argv0Index, shellVerb);
    for (let i = 0; i < words.length; i++) {
      let raw = cmdletPath(shellVerb, text.escaped.has(i) ? readCEscapes(words[i]) : words[i]);
      if (!raw || text.notFiles.has(i)) continue;
      // Command position: argv[0] is a binary name/path that legitimately lives
      // outside the workspace, so it is exempt — UNLESS a redirect operator is
      // glued to it (`cat</etc/shadow`, `date>/etc/cron.d/pwn`), which the glued/
      // leading handling below then splits apart.
      if (i === 0 && !/[<>]/.test(raw)) continue;
      // `bash -c "cat /etc/shadow"`: the VALUE is a whole re-parsed command in one
      // token that no path test can see into — re-lex it. Only AFTER the resolved
      // argv[0], so a wrapper's own like-named flag (`ionice -c 2 bash -c "…"`)
      // can't be mis-consumed as the shell's body.
      if (i > argv0Index && isShellReparseFlag(shellVerb, raw) && i + 1 < words.length) {
        const body = words[++i];
        if (depth < MAX_REPARSE_DEPTH) out.push(...extractPathTokens(body, depth + 1));
        continue;
      }
      if (process.platform === "win32" && WINDOWS_SLASH_SWITCH_COMMANDS.has(headVerb)
        && DOS_SWITCH.test(raw)) continue;

      // A redirect glued to / before a path (>f >>f 2>f <f) marks its target. The
      // operator can also sit MID-token when source and sink are glued
      // (`secrets.env>/dev/tcp/h/443`) — tokenizeCommand keeps that as ONE token, so
      // the leading-anchored match below would miss it and the network sink would
      // escape (R4-15). Detect an interior `>`/`>>`/`<` (optional fd number), emit
      // the LEFT as a read (the source), gate the RIGHT as the target. The left is
      // NOT emitted in command position — there it is argv[0], exempt.
      let action: "read" | "write" = "read";
      const glued = raw.match(/^(.+?)(\d*)(>>|>|<)(.*)$/);
      if (glued && glued[1]) {
        const leftRaw = glued[1];
        if (i > 0 && !BENIGN_PATHS.has(leftRaw.toLowerCase()) && looksLikePath(leftRaw)) {
          out.push({ path: leftRaw, action: "read", ...at });
        }
        action = glued[3] === "<" ? "read" : "write";
        raw = glued[4];
        if (!raw && i + 1 < words.length) raw = words[++i]; // `name> sink`
        if (!raw) continue;
      } else {
        const redir = raw.match(/^(\d*)(>>|>|<)(.*)$/);
        if (redir) {
          action = redir[2] === "<" ? "read" : "write";
          raw = redir[3];
          // Bare ">" with the path as the NEXT word: that word is the target.
          if (!raw && i + 1 < words.length) raw = words[++i];
        }
      }

      // dd names its files as operands: `if=` is read, `of=` is written.
      const ddOperand = shellVerb === "dd" ? /^(if|of)=(.+)$/i.exec(raw) : null;
      if (ddOperand) {
        raw = ddOperand[2];
        action = ddOperand[1].toLowerCase() === "of" ? "write" : "read";
      }

      // `--flag=/path` / `-o=/path` → keep the value side.
      if (raw.startsWith("-")) {
        const eq = raw.indexOf("=");
        if (eq === -1) continue; // a plain flag, not a path
        raw = raw.slice(eq + 1);
      }

      // Tokens arrive quote-stripped: a quoted path with spaces is ONE intact
      // token (in-boundary no longer fragments; escapes are seen whole).
      if (!raw) continue;
      if (BENIGN_PATHS.has(raw.toLowerCase())) continue;

      raw = expandTilde(raw);

      if (looksLikePath(raw)) out.push({ path: raw, action, ...at });
    }
  }
  return out;
}

// Expand a leading ~ exactly as bash will, so a gate sees the real target
// (~/secret → <home>/secret), not a project-relative-looking "~/secret". ONE
// implementation for the path tokens and the delete guard — they must never
// disagree on what a spelling resolves to.
function expandTilde(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

// Is this token shaped like a path that could escape the workspace? Absolute
// paths (POSIX /…, Windows C:\…, UNC \\…), and any token with a `..` segment.
// Plain relative tokens (`foo.txt`, `src/bar`) are intentionally NOT flagged:
// they resolve inside the project, which the mode already permits.
function looksLikePath(t: string): boolean {
  if (isAbsolute(t)) return true;              // /etc/passwd, \\server\share, C:\… on win32
  if (/^[A-Za-z]:[\\/]/.test(t)) return true;  // C:\ or C:/ — cross-platform recognition
  if (/(^|[\\/])\.\.([\\/]|$)/.test(t)) return true; // a `..` path segment
  return false;
}
