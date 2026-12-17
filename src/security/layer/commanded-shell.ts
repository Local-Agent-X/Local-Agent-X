/**
 * What a shell command may do in a chat turn the owner is commanding under
 * Agent in Command (autonomy/agent-in-command.ts `commandedTurn`) that no other
 * run's may.
 *
 * The owner's line (Peter, 2026-12-16): LAX in that turn acts as a coding agent
 * at the owner's terminal does, free on the rest of the machine and restricted
 * only about itself. So the rules that limit what a command does TO THE MACHINE
 * stand down for it: network clients and probes, detached sessions, a git
 * worktree, the registry and other system settings, scheduled tasks and login
 * items, a web server of its own, handing work to another app.
 *
 * What stays, in that turn too:
 *  - the rules that keep a command readable to the checks (eval, a pipe into a
 *    shell, encoded or obfuscated commands, inline interpreter programs), since
 *    a command the checks cannot read could do what the rules below refuse;
 *  - secrets and credentials, disk devices, running as administrator, mail
 *    sent as the user, a reverse shell's socket plumbing;
 *  - LAX's own rules: its port (whose API reaches past every gate), its engine
 *    and control files (shell-path-guard.ts, file-access.ts), the catastrophic
 *    delete floor;
 *  - the network rules while web access is strict: the allowlist is the owner's
 *    own choice of where the agent may reach, which a commanded turn keeps.
 *
 * Every other run (a scheduled job, a worker, an API run, another sender's
 * turn) gets no CommandedShell (commanded-shell-turn.ts), and with it every rule.
 */
import type { CommandRuleCategory } from "./shell-command-rule-table.js";

export interface CommandedShell {
  /** Network clients, probes and inline network programs may run: web access is not strict. */
  network: boolean;
}

/** The command-rule categories that stand down in a commanded turn (shell-command-rules.ts). */
export const COMMANDED_OPEN_CATEGORIES: ReadonlySet<CommandRuleCategory> = new Set<CommandRuleCategory>([
  "background", "checkout", "system-config", "persistence", "local-server", "opener",
]);

/** Restricted commands (shell-rules.ts DANGEROUS_INVOKE_BINS) a commanded turn may run:
 *  the system ones always, the network probes when `network`. mail and mailx stay refused. */
const OPEN_SYSTEM_BINS = ["mount", "umount", "open"];
const OPEN_PROBE_BINS = ["ping", "traceroute", "dig", "nslookup", "host", "getent", "resolve-dnsname"];

export function commandedInvokeBins(commanded: CommandedShell): ReadonlySet<string> {
  return new Set(commanded.network ? [...OPEN_SYSTEM_BINS, ...OPEN_PROBE_BINS] : OPEN_SYSTEM_BINS);
}
