/**
 * A personal agent's helper scripts: small programs on this computer that the
 * user registered for one agent (its calendar script, its Trello script), each
 * with the vault keys it needs.
 *
 * The user's approval is of the script's exact contents. Saving a helper in
 * the agent's settings records the file's SHA-256; a run hashes the file again
 * and refuses it when the two differ, so a changed script never runs with the
 * keys until the user saves it again. Without that, a script anyone (or any
 * agent) could edit would be a shell with the user's keys in it.
 *
 * A helper is something the user wrote and placed, never something that
 * arrived: no script in the app's own data folder is one, by its path or
 * through a link, whoever names it. Uploads are there, and an attached .mjs or
 * .py is an ordinary attachment. A workspace kept inside that folder is the
 * user's work and is not refused. Asked when it is saved and at each run, since
 * a record can also come from another computer's sync.
 *
 * A run gets only what it was registered with: its arguments as an argv array
 * (never a shell line), its keys as environment variables, and otherwise a
 * minimal environment (never the server's, which holds other keys). Its output
 * comes back with each of its keys' values blanked.
 *
 * The tools that run them are personal-helper-tools.ts.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute } from "node:path";
import { isLocalPath } from "../security/layer/local-path.js";
import { isAppPrivateData } from "../security/layer/lax-control-files.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { AgentTemplateStore } from "../agent-store/index.js";
import { killProcessTree } from "../process-tree-kill.js";
import type { PersonalAgentHelper } from "./types.js";

const HELPERS_MAX = 20;
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SCRIPT_BYTES_MAX = 1_000_000;
const RUN_TIMEOUT_MS = 120_000;
const OUTPUT_CHARS_MAX = 50_000;
export const HELPER_ARGS_MAX = 20;
export const HELPER_ARG_CHARS_MAX = 2000;

/** How each kind of script is started: the program, and the arguments before
 *  the script's path. */
const RUNNERS: Record<string, { program: () => string; before: string[]; env?: Record<string, string> }> = {
  ".js": { program: () => process.execPath, before: [], env: { ELECTRON_RUN_AS_NODE: "1" } },
  ".mjs": { program: () => process.execPath, before: [], env: { ELECTRON_RUN_AS_NODE: "1" } },
  ".cjs": { program: () => process.execPath, before: [], env: { ELECTRON_RUN_AS_NODE: "1" } },
  ".py": { program: () => (process.platform === "win32" ? "python" : "python3"), before: [] },
  ".ps1": { program: () => "powershell", before: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"] },
  ".sh": { program: () => "bash", before: [] },
};

/** The environment a helper runs in: what a program needs to start, and
 *  nothing of the server's own (it holds other keys). */
const PASSED_ENV = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "HOME", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "LANG", "TZ"];

export class HelperError extends Error {}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function refuseArrivedFile(name: string, path: string): void {
  if (isAppPrivateData(path)) throw new HelperError(`the script of "${name}" is in the app's own data folder, where attachments arrive; keep it in a folder of your own`);
}

/** Check one helper the user sent and record the contents they approved. */
function parseHelper(raw: unknown, hasSecret: (name: string) => boolean): PersonalAgentHelper {
  const helper = (raw ?? {}) as Record<string, unknown>;
  const name = typeof helper.name === "string" ? helper.name.trim() : "";
  if (!NAME.test(name)) throw new HelperError("a helper's name is 1 to 40 lowercase letters, digits, - or _");
  const description = typeof helper.description === "string" ? helper.description.trim().slice(0, 500) : "";
  if (!description) throw new HelperError(`say what the helper "${name}" does`);
  const path = typeof helper.path === "string" ? helper.path.trim() : "";
  if (!isAbsolute(path)) throw new HelperError(`the helper "${name}" needs the full path of its script`);
  // Before the script is looked at: a path on another machine contacts it.
  if (!isLocalPath(path)) throw new HelperError(`the script of "${name}" must be on this computer; a shared folder needs a drive letter`);
  refuseArrivedFile(name, path);
  if (!RUNNERS[extname(path).toLowerCase()]) throw new HelperError(`the helper "${name}" must be a ${Object.keys(RUNNERS).join(", ")} script`);
  let size: number;
  try { const stat = statSync(path); if (!stat.isFile()) throw new Error(); size = stat.size; } catch { throw new HelperError(`no script at ${path}`); }
  if (size > SCRIPT_BYTES_MAX) throw new HelperError(`the helper "${name}" is too big to be a script`);
  const secrets = Array.isArray(helper.secrets) ? [...new Set(helper.secrets.filter((s): s is string => typeof s === "string" && /^[A-Z0-9_]{1,64}$/.test(s)))] : [];
  const missing = secrets.filter((secret) => !hasSecret(secret));
  if (missing.length > 0) throw new HelperError(`not in the vault: ${missing.join(", ")}`);
  return { name, description, path, sha256: sha256(path), secrets, changes: helper.changes === true };
}

/** The helpers the user sent, checked, each recording the contents approved now. */
export function parseHelpers(value: unknown, hasSecret: (name: string) => boolean = (name) => getSecretsStoreSingleton()?.has(name) ?? false): PersonalAgentHelper[] {
  if (!Array.isArray(value)) throw new HelperError("helpers must be a list");
  if (value.length > HELPERS_MAX) throw new HelperError(`an agent holds ${HELPERS_MAX} helpers at most`);
  const helpers = value.map((raw) => parseHelper(raw, hasSecret));
  const names = helpers.map((helper) => helper.name);
  if (new Set(names).size !== names.length) throw new HelperError("two helpers have the same name");
  return helpers;
}

/** The helper tools an agent with these helpers holds: helper_read when one
 *  only reads, helper_run when one changes something. */
export function helperToolNames(helpers: readonly PersonalAgentHelper[] | undefined): string[] {
  const list = helpers ?? [];
  return [
    ...(list.some((helper) => !helper.changes) ? ["helper_read"] : []),
    ...(list.some((helper) => helper.changes) ? ["helper_run"] : []),
  ];
}

/** Which agent's helper is handed this vault key ("Mya's helper "calendar""),
 *  or undefined. A helper finds its keys by name, so renaming one would break it. */
export function helperUsingSecret(secretName: string, store = AgentTemplateStore.getInstance()): string | undefined {
  for (const template of store.list()) {
    const helper = template.personal?.helpers?.find((candidate) => candidate.secrets.includes(secretName));
    if (helper) return `${template.name}'s helper "${helper.name}" uses`;
  }
  return undefined;
}

/** The helpers as the agent's prompt lists them. Empty when it has none. */
export function helpersSection(helpers: readonly PersonalAgentHelper[] | undefined): string[] {
  if (!helpers?.length) return [];
  const line = (helper: PersonalAgentHelper) => `- ${helper.name} (${helper.changes ? "helper_run" : "helper_read"}): ${helper.description}`;
  return [`Your helper scripts, which the user set up for you; run one by name with its tool:\n${helpers.map(line).join("\n")}`];
}

export interface HelperRun { exitCode: number | null; output: string; timedOut: boolean }

/** Every value in `values` blanked out of `text`. */
function blank(text: string, values: ReadonlyArray<[string, string]>): string {
  let out = text;
  for (const [name, value] of values) if (value) out = out.split(value).join(`[secret ${name}]`);
  return out;
}

/** Run the helper with `args`, or throw HelperError saying why it may not run. */
export async function runAgentHelper(helper: PersonalAgentHelper, args: readonly string[], input?: string): Promise<HelperRun> {
  refuseArrivedFile(helper.name, helper.path);
  let current: string;
  try { current = sha256(helper.path); } catch { throw new HelperError(`the script of "${helper.name}" is gone from ${helper.path}`); }
  if (current !== helper.sha256) {
    throw new HelperError(`the script of "${helper.name}" changed after the user approved it, so it will not run with their keys. The user approves the new version by saving the helper again in this agent's settings.`);
  }
  const store = getSecretsStoreSingleton();
  const keys: Array<[string, string]> = helper.secrets.map((name) => [name, store?.get(name) ?? ""]);
  const gone = keys.filter(([, value]) => !value).map(([name]) => name);
  if (gone.length > 0) throw new HelperError(`not in the vault any more: ${gone.join(", ")}`);
  const runner = RUNNERS[extname(helper.path).toLowerCase()];
  const env: Record<string, string> = { ...runner.env };
  for (const name of PASSED_ENV) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  for (const [name, value] of keys) env[name] = value;

  return new Promise((resolve) => {
    let timedOut = false;
    const child = execFile(runner.program(), [...runner.before, helper.path, ...args], {
      cwd: dirname(helper.path), env, windowsHide: true, maxBuffer: 4 * OUTPUT_CHARS_MAX, encoding: "utf8",
    }, (error, stdout, stderr) => {
      clearTimeout(timer);
      const text = [stdout, stderr && `\n[stderr]\n${stderr}`].filter(Boolean).join("");
      const capped = text.length > OUTPUT_CHARS_MAX ? `${text.slice(0, OUTPUT_CHARS_MAX)}\n[output cut at ${OUTPUT_CHARS_MAX} characters]` : text;
      const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? null : 0;
      resolve({ exitCode: code, output: blank(capped, keys), timedOut });
    });
    const timer = setTimeout(() => { timedOut = true; killProcessTree(child); }, RUN_TIMEOUT_MS);
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}
