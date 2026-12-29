import type { ServerEvent, ToolDefinition, ToolResult } from "../types.js";
import type { SandboxMode } from "../sandbox/types.js";
import { getSandboxMode, execInSandbox, cageDenialNotices, sandboxWorkspaceFor } from "../sandbox/index.js";
import { isPortBound } from "./port-holders.js";
import { ok, err, blocked, timeout as timeoutResult } from "./result-helpers.js";
import { detectTargetShell, translateForShell, powershellCmdletHint, quotedGlobHint, windowsPathHint, workspacePrefixHint } from "./shell-translate.js";
import { resolveWindowsShell, recordAvSuspectKill, isLikelyAvKill } from "./shell-env.js";
import { cageNotReady, runCaged, type CagedOutput } from "./caged-spawn.js";
import { failingTestsSummary } from "./test-failure-summary.js";
import { noteMachineRefusal } from "./caged-failure-notice.js";
import { registerOwnedGroup } from "./owned-listeners.js";
import { workspaceRoot } from "../config.js";
import { resolveSecretEnv, secretEnvOf, secretEnvProgram, withheldOutputNote, type ResolvedSecretEnv, type SecretEnv } from "./shell-secret-env.js";
import { inboxWithheldOutput } from "../inbox/producers.js";
import { cwdOf, onEventOf, onProgressOf, runsToEndOf, sessionIdOf, toolCallIdOf } from "../tool-execution/internal-args.js";
import { holdForSendNow, movedToBackgroundResult } from "./shell-handoff.js";
import { vendorDriftHint } from "../protocols/vendor-drift.js";
import { shellEmulatorHint } from "./android-tools/shell-emulator-hint.js";
import { printedOnlyText, printOnlyRefusal } from "./shell-noop.js";
import { unifiedRegistry } from "./registry.js";
import { foundNothingResult } from "./shell-found-nothing.js";

type WithheldRun = { secrets: ResolvedSecretEnv & { withheld: string }; secretEnv: SecretEnv; command: string; key: string };

/** The run, when its output is the user's (shell-secret-env.ts secretManipulation); null otherwise. */
function withheldRunOf(secrets: ResolvedSecretEnv | null, secretEnv: SecretEnv | null, command: string, args: Record<string, unknown>): WithheldRun | null {
  if (!secrets?.withheld || !secretEnv) return null;
  return { secrets: secrets as ResolvedSecretEnv & { withheld: string }, secretEnv, command, key: toolCallIdOf(args) || String(Date.now()) };
}

type BashPreflight =
  | { refused: ToolResult }
  | { secrets: ResolvedSecretEnv | null; scrub: (text: string) => string; withheldRun: WithheldRun | null };

/** What is settled before a bash call runs anything: its stored secrets
 *  (refused when one cannot be used), and a command that only prints its own
 *  words, which runs nothing and is refused (shell-noop.ts). */
function bashPreflight(command: string, args: Record<string, unknown>): BashPreflight {
  let secretEnv;
  try { secretEnv = secretEnvOf(args); } catch (e) { return { refused: err((e as Error).message) }; }
  const secrets = secretEnv ? resolveSecretEnv(secretEnv, command) : null;
  if (secrets && "refusal" in secrets) return { refused: err(secrets.refusal) };
  const printed = printedOnlyText(command);
  if (printed !== null) return { refused: err(printOnlyRefusal(command, printed, (name) => unifiedRegistry.get(name) !== undefined)) };
  return { secrets, scrub: secrets ? secrets.scrub : (text: string) => text, withheldRun: withheldRunOf(secrets, secretEnv ?? null, command, args) };
}

/**
 * The result of a run whose output is the user's, not the model's: the
 * command worked on a secret's value in its own text (shell-secret-env.ts
 * secretManipulation). The scrubbed output goes to the inbox; the model gets
 * the exit and the reason, and no metadata string that could carry a byte of
 * it (the renderer prints the head of every string field).
 */
function withheldRunResult(
  run: WithheldRun,
  exit: string, stdout: string, stderr: string, failed: boolean, meta: Record<string, unknown>,
): ToolResult {
  inboxWithheldOutput({
    key: `withheld:${run.key}`, program: secretEnvProgram(run.command), secrets: [...new Set(Object.values(run.secretEnv))],
    reason: run.secrets.withheld, exit, output: stdout + (stderr ? `\n[stderr]\n${stderr}` : ""),
  });
  const note = withheldOutputNote(run.secrets.withheld, run.secretEnv, exit);
  return failed ? err(note, { ...meta, output_withheld: true }) : ok(note, { ...meta, output_withheld: true });
}

/**
 * Tool-progress streaming for one run. Emits a `tool_progress` ServerEvent at
 * most every 500ms with the latest tail of combined stdout/stderr, so the
 * chat UI can show live output during long-running commands (winget install,
 * npm install, model downloads). Without this the bash card sits silent for
 * the full timeout — agent and user can't distinguish "still working" from
 * "hung." Live failure (2026-05-07): ollama install via winget hung on UAC
 * for 5+ minutes; agent retried 11 times and tripped circuit breaker because
 * there was no progress signal to confirm forward motion. `render` is the
 * run's own view of a line (scrubbed, or the fixed note of a withheld run).
 */
// POSIX: the shell leads its own process group, so a server it backgrounds
// (`node server.js &`) keeps that group once the shell exits and is
// reparented, and its port is the agent's to reach (owned-listeners.ts
// registerOwnedGroup); a timeout or abort kills the group, background jobs
// included, as runCaged says it does. Windows has no groups and a detached
// child would open a console.
const GROUP_LEADER = process.platform === "win32" ? {} : { detached: true, onSpawn: registerOwnedGroup };

/** The command's progress line in the chat: its output so far, scrubbed, or
 *  a note that the output is withheld. */
function shellProgress(onEvent: ((e: ServerEvent) => void) | undefined, toolCallId: string | undefined, withheld: boolean, scrub: (line: string) => string) {
  return progressEmitter(onEvent, toolCallId, (line) => (withheld ? "running — the output goes to your inbox, not the model" : scrub(line)), withheld ? undefined : scrub);
}

/** How much of a running command's output its card shows live. */
const LIVE_OUTPUT_CHARS = 6000;

function progressEmitter(
  onEvent: ((e: ServerEvent) => void) | undefined,
  toolCallId: ReturnType<typeof toolCallIdOf>,
  render: (lastLine: string) => string,
  // The card's live output: the tail of what it printed, through the run's
  // scrub. Absent for a withheld run, whose output the card never shows.
  renderOutput?: (tail: string) => string,
): { onOutput: (captured: CagedOutput) => void } {
  const INTERVAL_MS = 500;
  const TAIL_CHARS = 200;
  let lastEmit = 0;
  let pending = false;
  let output: CagedOutput = { stdout: "", stderr: "" };
  const emit = (): void => {
    if (!onEvent) return;
    const now = Date.now();
    if (now - lastEmit < INTERVAL_MS) {
      if (!pending) {
        pending = true;
        setTimeout(emit, INTERVAL_MS - (now - lastEmit));
      }
      return;
    }
    pending = false;
    lastEmit = now;
    // Tail of combined output, with carriage-return overwrites collapsed
    // (winget/curl-style "downloading X% \r" updates) so the agent sees
    // the latest line, not a glob of overwrites.
    const combined = (output.stdout + output.stderr).slice(-TAIL_CHARS * 4);
    const lastLine = combined.split(/\r|\n/).filter((l) => l.trim()).slice(-1)[0] || combined.trim();
    const message = render(lastLine).slice(-TAIL_CHARS);
    if (!message) return;
    const live = renderOutput ? renderOutput((output.stdout + (output.stderr ? `\n${output.stderr}` : "")).slice(-LIVE_OUTPUT_CHARS)) : undefined;
    try { onEvent({ type: "tool_progress", toolName: "bash", toolCallId, message, ...(live ? { output: live } : {}) }); } catch { /* best-effort */ }
  };
  return { onOutput: (captured) => { output = captured; emit(); } };
}

/**
 * What a failed command's output does not say for itself, one line per
 * finding, in the order the agent should read them. Each hint names a real
 * cause the bare error hides: a cmdlet fired into bash, a Windows path, the
 * workspace/ prefix, a cage denial (file, then network, then a refused
 * loopback port that is listening on the host), a vendor CLI that moved
 * past its pinned skill, and the failing tests of a failed test run.
 */
function failureNotices(run: {
  sandboxMode: SandboxMode; stdout: string; stderr: string; out: string; cwd: string; command: string; code: number | null;
}): string {
  const { sandboxMode, stderr, out, cwd, command, code } = run;
  return [
    // A PowerShell cmdlet fired into POSIX bash surfaces only as "command not
    // found" (exit 127) — name the mistake so the agent switches tools instead
    // of re-emitting the same cmdlet (it did this 3× in one session).
    powershellCmdletHint(stderr),
    windowsPathHint(stderr),
    // `workspace/x` in a command is `<workspace>/workspace/x` — the file tools
    // forgive that prefix, bash cannot; say so instead of "No such file".
    workspacePrefixHint(stderr, cwd, undefined, command) ?? quotedGlobHint(command),
    // What the kernel cage did to the command. A denied credential dir reads as
    // a mystery "Operation not permitted", a denied connect as "host is down",
    // and a refused loopback port as a dead database: each notice names the
    // sandbox and the way through, so the agent reports it right (file first,
    // then network, then loopback; sandbox/denial-hints.ts).
    ...cageDenialNotices(sandboxMode, out, isPortBound),
    // The machine itself refused (Smart App Control, group policy, antivirus):
    // say what that means for the approach, and keep it in the machine facts
    // so the next chat or build plans around it (caged-failure-notice.ts).
    noteMachineRefusal(out, command),
    // A vendor CLI that fails may have moved past the pinned skill that
    // told the agent to run it (protocols/vendor-drift.ts).
    vendorDriftHint(command, code, stderr),
    // A failed test run: which tests, where and why, ahead of the runner's own
    // report, which a long run's cut can leave unread (test-failure-summary.ts).
    failingTestsSummary(out),
  ].filter(Boolean).join("\n");
}

/**
 * What a command that exited 0 still needs said, one line per finding.
 */
function successNotices(stderr: string, cwd: string, command: string): string {
  return [
    // A `workspace/…` path that failed inside a `… || echo "not found"`
    // exits 0 with the failure only in stderr; the model then believes
    // the fallback ("the CLI is not installed") — say what really happened.
    workspacePrefixHint(stderr, cwd, undefined, command) ?? quotedGlobHint(command),
    // An emulator booted from here opens a window the app does not show
    // (android-tools/shell-emulator-hint.ts). It is backgrounded, so the
    // command exits 0 at once.
    shellEmulatorHint(command),
  ].filter(Boolean).join("\n");
}

/** A command run inside the Docker sandbox, which has no host and no network:
 *  a failure says so, so the agent reports the constraint instead of
 *  concluding it lacks the tool. */
function runInDockerSandbox(cmd: string, sessionId: string | undefined): ToolResult {
  const sandboxStart = Date.now();
  const result = execInSandbox(cmd, { workspacePath: sandboxWorkspaceFor(sessionId) });
  const sandboxDuration = Date.now() - sandboxStart;
  const meta = { exit_code: result.exitCode, duration_ms: sandboxDuration, sandbox: "docker" };
  if (result.exitCode === 0) {
    return ok(
      result.stdout || `[exit 0 in ${sandboxDuration}ms — command succeeded with no captured output]`,
      meta,
    );
  }
  const sandboxNotice =
    "[sandbox: this command ran inside a Docker container (Alpine Linux, --network=none, workspace-only). " +
    "Host-OS commands (ipconfig, Get-NetIPConfiguration, etc.) and network access are not available. " +
    "If host access is required, tell the user to set LAX_SANDBOX=host or toggle Sandbox in Settings.]\n";
  return err(
    `${sandboxNotice}${result.stderr || result.stdout || `Exit code: ${result.exitCode}`}`,
    { ...meta, stderr: result.stderr },
  );
}

export const bashTool: ToolDefinition = {
  name: "bash",
  compactDescription: "Run a shell command (bash; Git Bash on Windows, else PowerShell — write POSIX sh). ESCAPE HATCH ONLY: prefer read/write/edit/glob/grep/http_request/browser over cat/echo/sed/ls/find/curl. Never dump env/credential files.",
  description:
    "Run a shell command (bash; on Windows uses Git Bash when installed, else PowerShell). " +
    "BASH IS THE ESCAPE HATCH, NOT THE DEFAULT. Spawning a shell is slower and less reliable than a purpose-built tool. Use these native tools instead whenever possible:\n" +
    "- List files in a directory → `glob` (NOT `ls`/`Get-ChildItem`)\n" +
    "- Read a file's contents → `read` (NOT `cat`/`Get-Content`/`type`)\n" +
    "- Search file contents → `grep` (NOT `grep`/`Select-String`/`findstr`)\n" +
    "- Find files by name → `glob` with a pattern (NOT `find`/`Get-ChildItem -Recurse`)\n" +
    "- Edit a file → `edit` (NOT `sed`/`awk` piping)\n" +
    "- Write a file → `write` (NOT `echo >` / heredoc)\n" +
    "- Install software → `bash` with the OS package manager: `winget install <Id>` (Windows), `brew install <name>` (macOS), `apt install <name>` (Linux). For Ollama on Windows, prefer the .exe from ollama.com — the winget entry skips first-run setup.\n" +
    "- Make HTTP requests → `http_request` (NOT `curl`/`wget`/`Invoke-WebRequest`)\n" +
    "- Open a URL → `browser` (NOT `start`/`open`)\n\n" +
    "Use bash ONLY for: build/test commands the project defines (npm/yarn/pytest/cargo), git operations beyond what tool surface covers, custom user-supplied scripts, OS-level operations no native tool exposes (process listing, env vars, services). " +
    "If you can do it with a native tool above, you MUST. Reaching for bash on something a native tool covers is a behavior bug — it's slower and the native tool returns cleaner, verifiable output.\n\n" +
    "When you DO use bash, prefer ONE focused command over piping multiple together. " +
    "For processing large JSON/CSV files, use `python -c \"import json; ...\"` instead of reading them line by line.\n\n" +
    "PROBE HYGIENE: to check whether a tool is installed, use a targeted probe (`command -v ffmpeg`, `where node`, `Get-Command demucs`) — NEVER dump the environment or credential files (`printenv`, `env`, `set`, `Get-ChildItem env:`, `cat ~/.aws/*`). " +
    "Secret-shaped output is redacted before you see it, so a dump wastes the call; read a specific variable by name only when you actually need it.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute" },
      secret_env: {
        type: "object",
        description: "Vault secrets for this command as environment variables: { ENV_VAR: SECRET_NAME }, e.g. { \"SUPABASE_ACCESS_TOKEN\": \"SUPABASE_TOKEN\" }. The value goes into the process environment only — reference it as $ENV_VAR or let the CLI read it — and is scrubbed from the output. Never put {{SECRET_NAME}} in the command text.",
        additionalProperties: { type: "string" },
      },
      timeout: {
        type: "number",
        description: "Timeout in milliseconds (default 120000 = 2 min). A command given longer moves to the background once it has run 2 minutes: the call returns a process session to check with process_status, and the command keeps running until its timeout.",
      },
    },
    required: ["command"],
  },
  async execute(args, signal?: AbortSignal) {
    const command = String(args.command);
    const timeout = (args.timeout as number) || 120_000;

    // Browser-open rejection (open/start/xdg-open <url>) now lives in the
    // shared evaluateShellCommand gate (security/shell-policy.ts), which the
    // SecurityLayer runs against every bash call pre-dispatch — so it covers
    // process_start/process_restart too, not just bash. Single source there.
    const abortSignal = signal;
    const onProgress = onProgressOf(args);
    const pre = bashPreflight(command, args);
    if ("refused" in pre) return pre.refused;
    const { secrets, scrub, withheldRun } = pre;

    const isWin = process.platform === "win32";
    // The same (memoized) Windows shell runCaged spawns, so translation and
    // spawn agree on it. A real Git Bash runs the model's POSIX commands natively (no rewrite);
    // only the PowerShell fallbacks need the POSIX→PS translation and the
    // `mkdir -p` rewrite. On a Git Bash shell those rewrites would CORRUPT a
    // valid command (`mkdir -p` is real bash), so they are gated on PowerShell.
    const winShell = isWin ? resolveWindowsShell() : null;
    const winUsesPowerShell = winShell !== null && winShell.kind !== "bash";

    let cmd = command;
    if (winUsesPowerShell) {
      cmd = cmd.replace(/\bmkdir\s+-p\s+/g, "New-Item -ItemType Directory -Force -Path ");
      // Rewrite POSIX-isms (`&&`, `||`, `/dev/null`) for PS 5.1 specifically;
      // pwsh 7+ handles `&&`/`||` natively (detectTargetShell returns a no-op
      // target there). Real bash and Mac/Linux never reach this branch.
      cmd = translateForShell(cmd, detectTargetShell(winShell!.path));
    }

    // Read before runCaged waits out a pending Windows fence proof: only a
    // guarded selection waits, and it settles to guarded or host, never docker.
    if (getSandboxMode() === "docker") {
      if (secrets) return err("secret_env is not available in the Docker sandbox: the container gets no host secrets.");
      return runInDockerSandbox(cmd, sessionIdOf(args));
    }

    // A run scrubbed or withheld for a vault secret keeps its output rules by
    // running to the end here, and a harness command (runsToEndOf) because its
    // caller reads the exit; any other moves to the background when the user
    // sends a message now, or once a command given a long timeout has run two
    // minutes (shell-handoff.ts).
    const sendNowHold = secrets || runsToEndOf(args) ? null : holdForSendNow(sessionIdOf(args), { timeoutMs: timeout });
    try {
      // _cwd (worktree, set by enforce-policy) wins; otherwise the WORKSPACE —
      // the same anchor relative agent paths resolve against (workspace/paths.ts)
      // — so `cat notes.txt` and write("notes.txt") mean one file, instead of
      // the shell landing a folder above it.
      const cwd = cwdOf(args) || workspaceRoot();

      const onEvent = onEventOf(args);
      const progress = shellProgress(onEvent, toolCallIdOf(args), withheldRun !== null, scrub);

      // Non-zero exits resolve with `code` set; a rejection means nothing ran.
      const outcome = await runCaged(cmd, {
        cwd,
        env: secrets?.env,
        signal: abortSignal,
        ...GROUP_LEADER,
        // A Windows cage still proving its fence: the command waits (bounded)
        // to run caged, or on the visible fallback, instead of being refused.
        // The wait is not the command's: it keeps its whole timeout, and the
        // harness's backstop leaves the wait out (awaitSandboxProof).
        onWait: () => onProgress?.("Waiting for the Windows shell cage check to finish before running the command…"),
        timeoutMs: timeout,
        // A background job (`npm run dev &`) keeps the pipes open after the
        // shell exits; the call returns when the shell does.
        settleOn: "exit",
        onOutput: progress.onOutput,
        handoff: sendNowHold?.signal,
      }).finally(() => sendNowHold?.release());

      // Map structured outcome to a tool-result envelope. metadata carries
      // structured fields (exit_code, duration_ms, stderr, recovery) so the
      // renderer can surface them as a compact header. See src/types.ts.
      if (outcome.kind === "abort") {
        return err("Aborted", { duration_ms: outcome.durationMs });
      }
      if (outcome.kind === "handoff") return movedToBackgroundResult(outcome, cmd, cwd, timeout, sendNowHold?.reason(), sessionIdOf(args));
      if (outcome.kind === "timeout") {
        const [stdout, stderr] = [scrub(outcome.stdout), scrub(outcome.stderr)];
        if (withheldRun) return withheldRunResult(withheldRun, `timed out after ${timeout / 1000}s`, stdout, stderr, true, { duration_ms: outcome.durationMs });
        return timeoutResult(
          `Command timed out after ${timeout / 1000}s.`,
          {
            duration_ms: outcome.durationMs,
            stderr: stderr || undefined,
            partial_output: (stdout || stderr)
              ? (stdout + (stderr ? "\n[stderr]\n" + stderr : "")).slice(-1500)
              : undefined,
            recovery: "Increase the `timeout` arg, OR use process_start for long-running commands so the call returns immediately with a session_id you can poll.",
          },
        );
      }

      const { code, durationMs, sandboxMode } = outcome;
      // Antivirus detection — scoped to the PowerShell path only. AV
      // behavior-shields (AVG/Avast/Norton/Defender heuristic) kill
      // powershell.exe mid-execution; a signed Git Bash is not that target,
      // and a fast no-output failure under it is a normal error (127 =
      // command-not-found), not an AV kill. isLikelyAvKill encodes that.
      // On a real PS-path kill we track it and surface a one-time UI banner
      // so the user sees what's wrong before debugging phantom hangs.
      const avSuspect = isLikelyAvKill({
        isPowerShell: winUsesPowerShell,
        code,
        elapsedMs: durationMs,
        stdoutLen: outcome.stdout.length,
        cmdLen: cmd.trim().length,
      });
      if (avSuspect) recordAvSuspectKill(onEvent);
      const [stdout, stderr] = [scrub(outcome.stdout), scrub(outcome.stderr)];
      if (withheldRun && !avSuspect) {
        return withheldRunResult(withheldRun, `exit ${code === null ? "?" : code} in ${durationMs}ms`, stdout, stderr, code !== 0 && code !== null, { exit_code: code, duration_ms: durationMs });
      }

      if (avSuspect) {
        return blocked(
          `Command was killed externally in ${durationMs}ms with no output — antivirus signature.`,
          {
            layer: "antivirus",
            exit_code: code,
            duration_ms: durationMs,
            av_suspect: true,
            recovery: "Add the project folder to AV exclusions, OR use http_request / native tools to avoid spawning a shell.",
          },
        );
      }

      if (code === 0 || code === null) {
        // exit 0 with no captured output is a real, named state — say so.
        // Programs writing only to a TTY (ollama pull, winget install)
        // routinely produce empty stdout. Don't retry; verify another way.
        const content = stdout
          ? (stderr ? stdout + "\n[stderr]\n" + stderr : stdout)
          : `[exit ${code === null ? "?" : code} in ${durationMs}ms — command finished with no captured output. If this was a CLI that writes progress to a TTY (ollama, npm install, winget), verify via filesystem or its REST API rather than re-running.]`;
        const notices = successNotices(stderr, cwd, command);
        return ok((notices ? notices + "\n" : "") + content, {
          exit_code: code,
          duration_ms: durationMs,
          stderr: stderr || undefined,
          stdout_empty: stdout.length === 0,
        });
      }

      const out = [stdout, stderr].filter(Boolean).join("\n");
      const notices = failureNotices({ sandboxMode, stdout, stderr, out, cwd, command, code });
      return foundNothingResult(command, code, stdout, stderr, durationMs) ?? err((notices ? notices + "\n" : "") + (out || `Exit code: ${code}`), {
        exit_code: code,
        duration_ms: durationMs,
        stderr: stderr || undefined,
      });
    } catch (e) {
      return cageNotReady(e, err((e as Error).message, { reason: "spawn failure" }));
    }
  },
};
