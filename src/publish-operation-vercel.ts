/**
 * Which Vercel CLI commands publish. Its own module because Vercel is the one
 * CLI in the publish table whose default is to deploy: a bare `vercel`, or
 * `vercel <folder>`, ships, so a first word nobody listed reads as a folder.
 * `vercel setup plugin --dry-run` raised a "Deploy unreviewed" card that way
 * (2026-12-29).
 */
import { flagValue, hasFlag, isSwitchedOn, positionals } from "./publish-operation-argv.js";
import type { PublishMatch } from "./publish-operation-table.js";

/** First words that ship no new code. From `vercel --help` (CLI 69.11.1) plus
 *  older names. `buy` is left out on purpose: it spends money, and no other
 *  gate sees a purchase made from the shell, so it keeps asking. */
const VERCEL_NON_DEPLOY = new Set([
  "activity", "agent", "agent-runs", "ai-gateway", "alerts", "alias", "api", "billing", "bisect", "blob", "build",
  "cache", "certs", "changelog", "ci", "comments", "connect", "crons", "curl", "daemons", "deploy-hooks", "dev",
  "dns", "docs", "doctor", "domains", "drains", "drives", "env", "environments", "feedback", "firewall", "flags",
  "git", "global-config", "health", "help", "httpstat", "init", "inspect", "install", "integration", "kb", "kms",
  "link", "list", "login", "logout", "logs", "ls", "mcp", "metrics", "microfrontends", "monitors", "networking",
  "open", "organizations", "pricing", "project", "projects", "promote", "pull", "redeploy", "redirects", "remove",
  "reviews", "rm", "rollback", "rolling-release", "routes", "sandbox", "schedules", "secrets", "security", "setup",
  "signup", "skills", "storage", "switch", "target", "teams", "telemetry", "templates", "token-pass", "tokens",
  "traces", "upgrade", "vcr", "version", "webhooks", "whoami",
]);

const VERCEL_VALUE_FLAGS = new Set([
  "--scope", "-S", "--token", "-t", "--cwd", "--local-config", "-A", "--global-config", "-Q", "--env", "-e",
  "--build-env", "-b", "--meta", "-m", "--regions", "--archive", "--target", "--team", "-T",
  "--project", "-p", "--environment", "--verify-path", "--delete-project-after",
]);

/** A word that could be a subcommand as well as a folder: no path in it. */
const BARE_WORD = /^[a-z][a-z0-9-]*$/i;

/** `vercel api …/deployments` with a body or a POST creates a deployment. */
function apiCreatesDeployment(words: string[], start: number): boolean {
  if (!words.slice(start).some((w) => /(?:^|\/)deployments\/?(?:\?|$)/.test(w)) || hasFlag(words, start, "--generate")) return false;
  const method = flagValue(words, start, "-X", "--method") ?? words.slice(start).find((w) => /^-X./.test(w))?.slice(2);
  return method ? method.toUpperCase() === "POST" : hasFlag(words, start, "-F", "--field", "-f", "--raw-field", "--input");
}

export function matchVercel(words: string[], at: number): PublishMatch | null {
  const start = at + 1;
  if (hasFlag(words, start, "--version", "-v", "--help", "-h")) return null;
  const [first, second, third] = positionals(words, start, VERCEL_VALUE_FLAGS);
  const dirArg = flagValue(words, start, "--cwd");
  if (first === "vcr" && second === "push") return { kind: "package-publish", label: "vercel vcr push", dirArg };
  if (first === "templates" && second === "deploy") return { kind: "deploy", label: "vercel templates deploy", dirArg };
  if (first === "api" && apiCreatesDeployment(words, start)) return { kind: "deploy", label: "vercel api (new deployment)", dirArg };
  if (first !== undefined && VERCEL_NON_DEPLOY.has(first)) return null;
  // `vercel deploy wait <deployment>` only watches one that exists.
  if (first === "deploy" && second === "wait" && third !== undefined) return null;
  // `--dry` is the deploy's own preview. It has no `--dry-run`, so a deploy
  // given one is still read as a deploy.
  if (isSwitchedOn(words, start, ["--dry"], VERCEL_VALUE_FLAGS)) return null;
  const unrecognized = first !== undefined && first !== "deploy" && BARE_WORD.test(first) ? first : undefined;
  const named = first === "deploy" || unrecognized ? ` ${first}` : "";
  const prod = hasFlag(words, start, "--prod") ? " --prod" : "";
  return { kind: "deploy", label: `vercel${named}${prod}`, dirArg, ...(unrecognized ? { unrecognized } : {}) };
}
