/**
 * Git settings as plain entries, and the environment as the way to hand them to
 * one git: nothing is written to disk, and nothing shows in a process listing.
 * Also the settings the server's own environment hands git, as far as a git with
 * no sign-in (signedOutGitEnv, git-safety.ts) may see them.
 */

/** One git setting; a null value is a key written with no `=`, which git reads as true. */
export interface GitSetting { key: string; value: string | null }

/** `text` with the user info of every address in it, where a login goes, left out. */
export const withoutLogin = (text: string): string => text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s]*@/g, "$1");

/** The variables that hand git `settings`, in order, over every config file. */
export function settingsEnv(settings: readonly GitSetting[]): Record<string, string> {
  if (settings.length === 0) return {};
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)], ...settings.flatMap(({ key, value }, i) =>
    [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value ?? "true"]])]);
}

// What git reads to say what a push or a diff in a repository comes to. Any other
// section holds something else's settings, some of them logins.
const REVIEW_SECTIONS: ReadonlySet<string> = new Set([
  "branch", "core", "diff", "extensions", "include", "includeif", "init", "protocol", "push", "remote", "safe", "submodule", "url", "user",
]);
const SIGN_IN_SECTIONS: ReadonlySet<string> = new Set(["credential", "http"]);
const PROGRAM_FOR_REMOTE = /^core\.(?:sshcommand|askpass|gitproxy)$/i;
// A proxy for a remote may hold a login written with no scheme in front, and a git
// with no sign-in reaches no remote.
const PROXY_FOR_REMOTE = /^remote\..+\.proxy(?:authmethod)?$/is;

/**
 * `settings` as the git that reviews a push may have them: no login in any. A
 * setting of how git signs in stays with its value emptied, because that it is
 * there decides whether the push can be reviewed.
 */
export function signedOutSettings(settings: readonly GitSetting[]): GitSetting[] {
  return settings.flatMap(({ key, value }): GitSetting[] => {
    const section = key.split(".", 1)[0].toLowerCase();
    if (SIGN_IN_SECTIONS.has(section)) return [{ key: withoutLogin(key), value: "" }];
    if (!REVIEW_SECTIONS.has(section) || PROGRAM_FOR_REMOTE.test(key) || PROXY_FOR_REMOTE.test(key)) return [];
    if (value === null) return [{ key: withoutLogin(key), value }];
    const shown = withoutLogin(value);
    // A rewrite rule for addresses that hold a login would match none without it,
    // and the push would be reviewed as not rewritten. So it covers every address
    // of its scheme, and a push it may send elsewhere is refused.
    const covers = section === "url" && shown !== value ? shown.replace(/(:\/\/)[^]*$/, "$1") : shown;
    return [{ key: withoutLogin(key), value: covers }];
  });
}

// git's own quoting: '…' with a quote or ! outside it, as '\''.
const QUOTED = String.raw`'(?:[^']|'\\['!]')*'`;
const PARAMETER = new RegExp(String.raw`\s*(${QUOTED})(?:(=)(${QUOTED})?)?(?=\s|$)`, "y");
const unquoted = (text: string): string => text.slice(1, -1).replace(/'\\(['!])'/g, "$1");

/** The entries of GIT_CONFIG_PARAMETERS, `'key'='value'` or the older `'key=value'`.
 *  git runs nothing on a list it cannot read, so neither is one answered here. */
function parameters(text: string): GitSetting[] {
  const settings: GitSetting[] = [];
  PARAMETER.lastIndex = 0;
  while (PARAMETER.lastIndex < text.trimEnd().length) {
    const match = PARAMETER.exec(text);
    if (!match) return [];
    const first = unquoted(match[1]), equals = first.indexOf("=");
    if (match[2]) settings.push({ key: first, value: match[3] === undefined ? null : unquoted(match[3]) });
    else settings.push(equals < 0 ? { key: first, value: null } : { key: first.slice(0, equals), value: first.slice(equals + 1) });
  }
  return settings;
}

/** The settings `env` hands git, in the order git reads them. */
export function handedOverSettings(env: NodeJS.ProcessEnv = process.env): GitSetting[] {
  const numbered = Array.from({ length: Math.min(Number(env.GIT_CONFIG_COUNT) || 0, 10_000) }, (_, i) =>
    ({ key: env[`GIT_CONFIG_KEY_${i}`] ?? "", value: env[`GIT_CONFIG_VALUE_${i}`] ?? "" })).filter(({ key }) => key !== "");
  return [...numbered, ...parameters(env.GIT_CONFIG_PARAMETERS ?? "")];
}
