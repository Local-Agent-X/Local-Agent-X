/**
 * The turn's thinking effort, as the `claude` CLI takes it: `--effort <level>`.
 *
 * The direct-HTTP path sends effort as `output_config.effort`; the CLI path
 * sent nothing, so every chat that ran on the CLI thought at the CLI's own
 * default whatever the user's think level, and Handler mode's low cap
 * (drive-mode/index.ts driveEffort) never reached the model (found
 * 2026-12-19). The levels are the same five (low, medium, high, xhigh, max).
 *
 * An older CLI rejects a flag it does not know, and a rejected flag fails
 * every turn. So the flag goes only to a CLI whose own `--help` lists it,
 * asked once per process; until the answer is in, and where it is no, the
 * call runs as before, at the CLI's default.
 */
import { exec } from "node:child_process";
import type { AnthropicEffort } from "../../anthropic-models.js";
import { npmAugmentedEnv } from "../cli-path.js";

let supported: boolean | null = null;
let asking: Promise<boolean> | null = null;

/** Does this CLI's help list `--effort`? */
export function helpListsEffort(help: string): boolean {
  return /(^|\s)--effort(?=[\s=<])/m.test(help);
}

/** Ask the installed CLI once whether it takes `--effort`. */
export function cliTakesEffort(): Promise<boolean> {
  if (supported !== null) return Promise.resolve(supported);
  asking ??= new Promise<boolean>((resolve) => {
    exec("claude --help", { timeout: 10_000, env: npmAugmentedEnv(), windowsHide: true }, (err, stdout) => {
      supported = !err && helpListsEffort(String(stdout));
      resolve(supported);
    });
  });
  return asking;
}

/** The args that carry `effort` to a CLI that takes it; none otherwise. */
export async function cliEffortArgs(effort: AnthropicEffort | undefined): Promise<string[]> {
  if (!effort || !(await cliTakesEffort())) return [];
  return ["--effort", effort];
}

/** For tests: answer as a CLI that does (or does not) take the flag. */
export function setCliTakesEffortForTest(value: boolean | null): void {
  supported = value;
  asking = null;
}
