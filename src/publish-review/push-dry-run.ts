/**
 * Ask git which refs a `git push` would update, without updating them: a push
 * dry run with the agent's own arguments. This is the only way to get the exact
 * answer — the refspec, push.default, remote.*.push, a `HEAD:refs/heads/x`
 * destination and `--tags`/`--all`/`--mirror` all resolve inside git, and
 * re-implementing that resolution would drift from it.
 *
 * Done in parts, so that the git with the user's sign-in never opens the
 * agent's repository (git-sign-in.ts) and the git in it can connect nowhere:
 *   1. there, with no sign-in: where the push goes (push-transport-guard.ts)
 *      and the user's own settings as they apply to it;
 *   2. in the app's own empty folder, signed in: `git ls-remote <address>`, the
 *      refs that remote holds;
 *   3. there again, with no sign-in: the dry run, against a stand-in that
 *      answers with those refs (push-stand-in.ts).
 *
 * It signs in with the user's own credential helpers and ssh, never the
 * repository's; a user with no helper, pushing to GitHub, is signed in with the
 * token they connected the GitHub integration with (githubTokenFor). Arguments
 * that would make git EXECUTE a program (--receive-pack / --exec) are refused
 * before the user approved anything, and so is a destination that is not a plain
 * network remote, a push whose own git options or environment the dry run would
 * not reproduce (refusePushInvocation), and a repository whose config would
 * change how the push connects or signs in.
 *
 * What it does not say, because listing refs is a read: whether the user may
 * write to the remote (a public one lists its refs to anyone), and whether the
 * server takes --atomic or push options. A --signed push is not reviewed: git
 * says the stand-in does not support it. Refs a server lists only to a push are
 * not seen. The push itself meets all of these, and fails, or goes on, by itself.
 */
import { signedInGit, type GitSetting } from "../git-sign-in.js";
import { gitErrorLine } from "./git-exec.js";
import { isUserScope, readConfig, readUserConfig } from "./config-scope.js";
import { approvedPushTargets, isLongOption, type PushTarget } from "./push-transport-guard.js";
import { pushToStandIns, type RemoteRef, type StandIn } from "./push-stand-in.js";
import { githubIntegrationToken, type GithubToken } from "./github-token.js";
import { TOKEN_ENV, TOKEN_HELPER } from "../sync/git-auth.js";
import type { RefUpdate } from "./change-set-types.js";
import type { PublishOperation } from "../publish-operation.js";

// Options the dry run sets itself, or that only change what it prints, by
// their positive names. git keeps the last value given and the agent's
// arguments come after the dry run's own, so every spelling git reads as one
// of these is dropped: an abbreviation (`--veri`), a negation (`--no-dr`
// would make the push real) and a negated negation (`--no-no-verify` is
// `--verify`). -u/--set-upstream changes local config and says nothing about
// which refs move.
const STRIPPED_LONG = ["dry-run", "porcelain", "verify", "recurse-submodules", "quiet", "verbose", "progress", "set-upstream"];
const STRIPPED_SHORT = new Set(["-n", "-q", "-v", "-u"]);
const executesProgram = (a: string): boolean => isLongOption(a, "receive-pack", 4) || isLongOption(a, "exec", 1);

/** The refs are asked of the remote over the network, and a sign-in can be slow. */
const GIT_REMOTE_TIMEOUT_MS = 45_000;

// The config that decides how a signed-in connection is made. None the
// repository sets reaches the signed-in git, but the push itself runs in the
// repository and takes them all: a proxy, TLS checks off, its own CA, a pinned
// address. So when the repository sets any of it, other than a credential helper,
// a buffer size, a timeout or the HTTP version, the push is refused rather than
// reviewed as one that connects some other way.
const CONNECTION_CONFIG = "^(credential|http)\\.|^remote\\..+\\.proxy(authmethod)?$";
const INERT_HTTP = new Set(["postbuffer", "lowspeedlimit", "lowspeedtime", "version"]);

// The GitHub integration's token, through sync/git-auth.ts's helper: it
// answers from the child's environment, so the token never enters argv or a file. The
// URL scope has git ask it only for https://github.com, the host the token is
// for, wherever a rewrite or a redirect sends the push. It is lent only when
// the user has no helper of their own, because git hands a credential that
// worked to every helper to store, and theirs would keep the token.
const GITHUB_TOKEN_HELPER = { key: "credential.https://github.com.helper", value: TOKEN_HELPER };
const GITHUB_HTTPS = /^https:\/\/(?:[^/@]*@)?github\.com(?::443)?(?:\/|$)/i;

/** `unsafe`: refused because the push could go somewhere, send something or
 *  run a program the review cannot see; a dry run that merely failed is not. */
export type PushDryRunResult = { ok: true; refs: RefUpdate[] } | { ok: false; reason: string; unsafe?: true };

/** What the push's command gives git besides its push arguments. */
export type PushInvocation = Pick<PublishOperation, "gitOptions" | "gitEnv">;

// What may stand in front of `push` and leave it the push the dry run runs.
// The dry run runs in the command's directory (the one -C IS that directory)
// with none of the command's other git options or variables, so any other
// option (-c / --config-env url.*.insteadOf, remote.*, core.sshCommand,
// credential.*, core.hooksPath, include.path, push.*; --git-dir, --work-tree,
// --bare, --exec-path, --namespace) or variable (GIT_*, PATH, HOME, a proxy)
// could send the real push elsewhere, send other refs, or start a program the
// review never saw. Refused rather than applied: a short list of the inert
// ones is what can be proved.
const INERT_GIT_OPTIONS = new Set(["--no-pager", "-P", "--no-advice", "--no-optional-locks"]);
const INERT_CONFIG_KEY = /^(?:user\.(?:name|email)|color\..+|advice\..+)$/;
const INERT_ENV = /^(?:LANG|LANGUAGE|LC_[A-Z]+|GIT_TERMINAL_PROMPT)$/;
const NOT_APPLIED = "and the review cannot apply it; not run before approval";

// The subsection is often a URL, and a URL can carry a token.
const shownKey = (key: string): string => key.replace(/^([^.]*)\..*\.([^.]*)$/, "$1.*.$2");

/** Why the push cannot be reviewed as the command will run it, or null. */
export function refusePushInvocation({ gitOptions = [], gitEnv = [] }: PushInvocation): string | null {
  let dirs = 0;
  for (const { name, value } of gitOptions) {
    if (INERT_GIT_OPTIONS.has(name) || (name === "-C" && ++dirs === 1)) continue;
    if (name === "-c" || name === "--config-env") {
      const key = (value ?? "").split("=", 1)[0].toLowerCase();
      if (INERT_CONFIG_KEY.test(key)) continue;
      return `the command sets git config ${shownKey(key)} (${name}) for the push, which can change where it connects, what it sends or what it runs, ${NOT_APPLIED}`;
    }
    return `the command gives git ${name === "-C" ? "-C more than once" : name} before push, which can change the repository, transport or programs the push uses, ${NOT_APPLIED}`;
  }
  const variable = gitEnv.find((n) => !INERT_ENV.test(n));
  return variable === undefined ? null
    : `the command sets ${variable} in the push's environment, which can change where it connects, what it sends or what it runs, ${NOT_APPLIED}`;
}

/** The agent's push arguments minus every one git would read as a stripped option. */
export function passThroughArgs(pushArgs: string[]): string[] {
  return pushArgs.filter((a) => {
    if (STRIPPED_SHORT.has(a)) return false;
    const positive = a.replace(/^--(?:no-)+/, "--");
    return !STRIPPED_LONG.some((full) => isLongOption(positive, full, 1));
  });
}

/** The user's own git settings as they apply to the repository at `cwd`, less the
 *  url rewrites (already followed in the address a push goes to), or why the
 *  repository's config rules out signing in for it. */
export async function userSettings(cwd: string): Promise<{ ok: true; settings: GitSetting[] } | { ok: false; reason: string }> {
  const unread = (why: string) => ({ ok: false as const, reason: `git could not read the config that decides how the dry run signs in (${why}); not run before approval` });
  const connection = await readConfig(cwd, CONNECTION_CONFIG);
  if (!connection.ok) return unread(connection.reason);
  for (const entry of connection.entries) {
    const section = entry.key.split(".", 1)[0];
    const variable = entry.key.slice(entry.key.lastIndexOf(".") + 1);
    if (isUserScope(entry.scope) || (section === "credential" && variable === "helper") || (section === "http" && INERT_HTTP.has(variable))) continue;
    return { ok: false, reason: `the repository's git config (${entry.scope}) sets ${shownKey(entry.key)}, which changes how the dry run would connect or sign in with your saved credentials; not run before approval` };
  }
  const user = await readUserConfig(cwd);
  if (!user.ok) return unread(user.reason);
  return { ok: true, settings: user.entries.filter((e) => !e.key.startsWith("url.")).map(({ key, value }) => ({ key, value })) };
}

/** The GitHub integration's token, when asking `url` for its refs signs in with
 *  it: the user's settings give no credential helper (at most resets) and the
 *  address is github.com over HTTPS. */
export function githubTokenFor(url: string, settings: readonly GitSetting[]): GithubToken | null {
  if (!GITHUB_HTTPS.test(url) || settings.some((s) => /^credential\.(?:.*\.)?helper$/.test(s.key) && s.value !== "")) return null;
  return githubIntegrationToken();
}

/** The refs the remote at `url` holds, asked signed in as the user. */
async function remoteRefs(url: string, settings: readonly GitSetting[]): Promise<RemoteRef[] | { failed: string }> {
  const token = githubTokenFor(url, settings);
  try {
    const listed = await signedInGit(["ls-remote", "--", url], {
      settings: token ? [...settings, GITHUB_TOKEN_HELPER] : settings,
      timeoutMs: GIT_REMOTE_TIMEOUT_MS,
      ...(token ? { env: { [TOKEN_ENV]: token.value } } : {}),
    });
    // HEAD and the commit behind each tag (`^{}`) are listed to a reader, not to a push.
    return listed.split(/\r?\n/).map((l) => l.split("\t")).filter(([, name]) => name?.startsWith("refs/") && !name.endsWith("^{}")).map(([sha, name]) => ({ sha, name }));
  } catch (e) {
    const err = e as { code?: number | string; killed?: boolean; stderr?: string; message: string };
    return { failed: gitErrorLine({ code: typeof err.code === "number" ? err.code : null, stderr: err.stderr || err.message, missing: err.code === "ENOENT", timedOut: err.killed === true && typeof err.code !== "string" }) };
  }
}

/** The addresses git would go to, of every one the push could mean: with more
 *  than one, git is asked, so the sign-in goes to no remote the push does not. */
async function destinations(cwd: string, passed: string[], targets: PushTarget[], settings: readonly GitSetting[]): Promise<PushTarget[]> {
  const distinct = [...new Map(targets.map((t) => [t.from, t])).values()];
  if (distinct.length < 2) return distinct;
  const { asked } = await pushToStandIns(cwd, passed, distinct.map(({ from }) => ({ from, refs: [] })), settings);
  return distinct.filter(({ from }) => asked.includes(from));
}

export async function pushDryRun(cwd: string, pushArgs: string[], invocation: PushInvocation): Promise<PushDryRunResult> {
  const invoked = refusePushInvocation(invocation);
  if (invoked) return { ok: false, reason: invoked, unsafe: true };
  if (pushArgs.some(executesProgram)) {
    return { ok: false, reason: "the push names a custom --receive-pack/--exec program, which a dry run would execute; not run before approval", unsafe: true };
  }
  const passed = passThroughArgs(pushArgs);
  const approved = await approvedPushTargets(cwd, passed);
  if ("refusal" in approved) return { ok: false, reason: approved.refusal, unsafe: true };
  const user = await userSettings(cwd);
  if (!user.ok) return { ...user, unsafe: true };
  const standIns: StandIn[] = [];
  for (const { from, url } of await destinations(cwd, passed, approved.targets, user.settings)) {
    const refs = await remoteRefs(url, user.settings);
    if ("failed" in refs) return { ok: false, reason: `git push --dry-run failed: ${refs.failed}` };
    standIns.push({ from, refs });
  }
  const { result: r, strayed } = await pushToStandIns(cwd, passed, standIns, user.settings);
  if (strayed) return { ok: false, reason: "where the push goes changed while it was being checked; not run before approval", unsafe: true };
  const refs = parsePorcelain(r.stdout);
  // A push with a rejected ref exits non-zero but still reports every ref.
  if (refs.length === 0 && (r.code !== 0 || r.missing || r.timedOut)) {
    return { ok: false, reason: `git push --dry-run failed: ${gitErrorLine(r)}` };
  }
  return { ok: true, refs };
}

/**
 * Parse `git push --porcelain` output:
 *   To <url>
 *   <flag>\t<from>:<to>\t<summary> (<reason>)
 *   Done
 * flag: ' ' fast-forward, '+' forced, '-' deleted, '*' new, '!' rejected,
 * '=' up to date. The summary carries abbreviated shas for updates
 * (`old..new`, `old...new`); callers resolve them to full shas.
 */
export function parsePorcelain(stdout: string): RefUpdate[] {
  const refs: RefUpdate[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^([ +\-*!=])\t([^\t]*)\t(.*)$/.exec(line);
    if (!m) continue;
    const [, flag, spec, summary] = m;
    const colon = spec.lastIndexOf(":");
    const localRef = colon >= 0 ? spec.slice(0, colon) : "";
    const remoteRef = colon >= 0 ? spec.slice(colon + 1) : spec;
    const range = /^([0-9a-f]{4,64})\.\.\.?([0-9a-f]{4,64})/.exec(summary);
    const note = /\(([^)]*)\)\s*$/.exec(summary)?.[1];
    const status: RefUpdate["status"] =
      flag === "*" ? "new" : flag === "+" ? "forced" : flag === "-" ? "deleted"
        : flag === "!" ? "rejected" : flag === "=" ? "up-to-date" : "fast-forward";
    refs.push({
      remoteRef,
      localRef,
      status,
      ...(range ? { oldSha: range[1], newSha: range[2] } : {}),
      ...(status === "rejected" && note ? { note } : {}),
    });
  }
  return refs;
}
