import { exec, execSync } from "node:child_process";
import { buildToolchainEnv } from "../desktop-contract/child-env-policy.js";

// On Windows, `npm install -g` puts CLIs (claude.cmd, codex.cmd) at the npm
// global prefix, but the running Node process's PATH doesn't include that
// directory until the process restarts. Resolve the prefix once and merge it
// into PATH for any spawn that needs to find a globally-installed CLI.
let _npmGlobalBin: string | null = null;
let _npmGlobalBinLookup: Promise<string> | null = null;
// Bumped by resetNpmAugmentedEnvCache: a lookup started before a reset does
// not write its answer over the cleared cache.
let _cacheGeneration = 0;

const binOfPrefix = (prefix: string): string => (process.platform === "win32" ? prefix : `${prefix}/bin`);

/**
 * Resolve (and cache) the npm global bin directory — the dir `npm install -g`
 * drops CLIs into. Returns "" if it can't be resolved. Exported so callers
 * that build a scrubbed child env from scratch (rather than spreading
 * process.env) can still prepend it to PATH so a globally-installed `claude`
 * resolves. See src/self-edit/child-env.ts.
 */
export function getNpmGlobalBin(): string {
  if (_npmGlobalBin === null) {
    try {
      const prefix = execSync("npm config get prefix", { timeout: 5000, stdio: "pipe", env: buildToolchainEnv() }).toString().trim();
      _npmGlobalBin = binOfPrefix(prefix);
    } catch { _npmGlobalBin = ""; }
  }
  return _npmGlobalBin;
}

/** The npm global bin as far as it is known, without looking: null before the first lookup. */
export const knownNpmGlobalBin = (): string | null => _npmGlobalBin;

export function npmAugmentedEnv(): NodeJS.ProcessEnv {
  const bin = getNpmGlobalBin();
  if (!bin) return process.env;
  const sep = process.platform === "win32" ? ";" : ":";
  return { ...process.env, PATH: `${bin}${sep}${process.env.PATH || ""}` };
}

/**
 * Resolve the npm global bin without holding the event loop, and cache it, so
 * getNpmGlobalBin and npmAugmentedEnv then answer at once. `npm config get
 * prefix` takes one to two seconds on Windows: run through getNpmGlobalBin's
 * execSync from a request handler, that was the whole server answering nothing
 * for that long (2026-12-25, a sign-in status poll shortly after start).
 * Anything on a request path or at start-up awaits this; the synchronous
 * lookup stays for the callers that cannot wait.
 */
export function resolveNpmGlobalBin(): Promise<string> {
  if (_npmGlobalBin !== null) return Promise.resolve(_npmGlobalBin);
  const generation = _cacheGeneration;
  return (_npmGlobalBinLookup ??= new Promise<string>((resolve) => {
    exec("npm config get prefix", { timeout: 5000, env: buildToolchainEnv(), windowsHide: true }, (err, stdout) => {
      const found = err ? "" : binOfPrefix(String(stdout).trim());
      if (generation === _cacheGeneration) {
        _npmGlobalBinLookup = null;
        if (_npmGlobalBin === null) _npmGlobalBin = found;
      }
      resolve(found);
    });
  }));
}

/** The CLIs whose presence the app reports and whose sign-in it starts. */
export type ProbedCli = "claude" | "codex" | "grok";

/**
 * What `<cli> --version` prints, without holding the event loop: null when the
 * CLI is not installed or does not answer in five seconds. `env` builds the
 * child's environment once the npm global bin is known (by default PATH with
 * that directory in front); a CLI installed somewhere else passes its own.
 */
export async function cliVersionOutput(cli: ProbedCli, env: () => NodeJS.ProcessEnv = npmAugmentedEnv): Promise<string | null> {
  await resolveNpmGlobalBin();
  return new Promise<string | null>((resolve) => {
    exec(`${cli} --version`, { timeout: 5000, env: env(), windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

export function resetNpmAugmentedEnvCache(): void {
  _npmGlobalBin = null;
  _npmGlobalBinLookup = null;
  _cacheGeneration++;
}
