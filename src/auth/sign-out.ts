/**
 * Signing this computer out of a model subscription, the same for every button and route
 * that does it: Settings on this computer and the paired phone. Nothing that was under way
 * for the provider stores afterwards: a waiting sign-in ends, and a code or a renewal the
 * provider is still answering is dropped (sign-in-flow.ts watchSignOut).
 *
 * No copy of it starts anything new either: the one a build gives the Codex command line is
 * removed (dropCodexCopy), and Claude processes kept ready are ended. What already runs on
 * it may finish: cutting a build or a change to the app off half-way would leave it broken.
 *
 * Claude also runs on Claude Code's own sign-in when it has none here (anthropicCliSignIn),
 * so that one is signed out with it. A sign-in the Codex or Grok command line still holds
 * is left alone, as it may be the user's own, and said to be there: app builds (app-build CLI) and changes to the app
 * (self-edit) use those. An xAI API key is no sign-in and stays.
 */
import { exec } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { knownNpmGlobalBin, npmAugmentedEnv, resolveNpmGlobalBin } from "../anthropic-client/cli-path.js";
import { retireWarmPool } from "../anthropic-client/warm-pool/pool.js";
import { getAuthPath } from "../config.js";
import { resolveSignInNotices } from "../inbox/producers.js";
import { createLogger } from "../logger.js";
import { forgetProviderUsage } from "../providers/usage-windows.js";
import { programOnPath } from "../tools/shell-path.js";
import { cancelAnthropicCliOAuth } from "./anthropic-login.js";
import { anthropicCliSignIn, deleteAnthropicTokens } from "./anthropic.js";
import { codexCliHasSignIn, dropCodexCopy } from "./codex-mirror.js";
import { cancelOAuthLogin, loadTokens } from "./index.js";
import { noteSignedOut } from "./sign-in-flow.js";
import type { SignInProvider } from "./sign-in-notice.js";
import { borrowsASignIn } from "./storage.js";
import { cancelXaiLogin } from "./xai-login.js";
import { deleteXaiTokens } from "./xai.js";

const logger = createLogger("auth-sign-out");

/** What was stored here is gone, and something else still holds a sign-in of the provider: `message` says what. */
export class StillConnectedError extends Error {}

interface SignOut {
  /** Give up the sign-in that waits. */
  cancel(): void;
  /** Remove the sign-in stored here, and its copies. */
  forget(): void;
  /** End what else holds one; what still does then, as a sentence for the user. */
  endOthers(): Promise<string | null> | string | null;
}

const SIGN_OUTS: Record<SignInProvider, SignOut> = {
  anthropic: {
    cancel: cancelAnthropicCliOAuth,
    forget() {
      deleteAnthropicTokens();
      retireWarmPool();
    },
    endOthers: endClaudeCode,
  },
  codex: {
    cancel: cancelOAuthLogin,
    forget() {
      const path = getAuthPath();
      const tokens = loadTokens();
      if (existsSync(path)) unlinkSync(path);
      dropCodexCopy(tokens);
      forgetProviderUsage("codex");
    },
    endOthers: () => codexCliHasSignIn() ? CODEX_STILL_HOLDS_ONE : null,
  },
  xai: {
    cancel: cancelXaiLogin,
    forget: deleteXaiTokens,
    endOthers: () => existsSync(join(homedir(), ".grok", "auth.json")) ? GROK_CLI_HOLDS_ONE : null,
  },
};

/** Whose it is can't be told: the user's `codex login`, or a copy of LAX's that a build left and Codex
 *  has renewed since (dropCodexCopy knows its own only by the token). */
const CODEX_STILL_HOLDS_ONE = "ChatGPT is disconnected from your chats, but Codex on your computer still holds a ChatGPT sign-in, perhaps left by an app build. App builds and changes to Local Agent X can still use it. To remove it, run \"codex logout\" in a terminal there.";
const GROK_CLI_HOLDS_ONE = "Grok is disconnected from your chats, but the Grok command line on your computer has its own sign-in, which changes to Local Agent X can still use. Sign out of it there to end that too.";

/** Yes too while it is not known yet where npm puts programs: looking takes a second or two. */
function mayRunClaudeCode(): boolean {
  const npmBin = knownNpmGlobalBin();
  if (npmBin === null) { void resolveNpmGlobalBin(); return true; }
  return programOnPath("claude", [npmBin, process.env.PATH].filter(Boolean).join(delimiter));
}

/** Why signing out here would leave the provider connected; null when it would not. */
export function signOutObstacle(provider: SignInProvider): string | null {
  if (borrowsASignIn()) return "This copy of Local Agent X runs on another one's sign-ins. Disconnect it there.";
  if (provider !== "anthropic") return null;
  if (process.env.ANTHROPIC_OAUTH_TOKEN?.trim()) {
    return "Claude is connected through ANTHROPIC_OAUTH_TOKEN, which is set on your computer. Remove that there to disconnect it.";
  }
  return anthropicCliSignIn() === "usable" && !mayRunClaudeCode()
    ? "Claude is connected through Claude Code's sign-in on your computer, and Claude Code wasn't found there to sign it out."
    : null;
}

/** Claude Code's own sign-in, wherever it keeps it. */
export async function signOutOfClaudeCode(): Promise<string> {
  await resolveNpmGlobalBin();
  // Within what the phone waits for an answer.
  const { stdout, stderr } = await promisify(exec)("claude auth logout", { timeout: 10_000, env: npmAugmentedEnv(), windowsHide: true });
  forgetProviderUsage("anthropic"); // LAX reads that sign-in when it has none of its own
  return stdout + stderr;
}

/** End whatever sign-in of the provider is under way, and let it store nothing. */
export function endSignIns(provider: SignInProvider): void {
  noteSignedOut(provider);
  SIGN_OUTS[provider].cancel();
}

/** Claude Code's sign-in, also one that ran out: Claude Code renews it, and Claude would be connected again. */
async function endClaudeCode(): Promise<string | null> {
  if (anthropicCliSignIn() !== "none") {
    await signOutOfClaudeCode().catch((e: Error) => logger.warn(`Claude Code could not be signed out: ${e.message}`));
  }
  const obstacle = signOutObstacle("anthropic");
  if (obstacle) return obstacle;
  const left = anthropicCliSignIn();
  if (left === "none") return null;
  return left === "usable"
    ? "Claude Code on your computer could not be signed out, and Claude is still connected through it. Sign out of Claude Code there."
    : "Claude Code on your computer could not be signed out. Its sign-in has run out, but once Claude Code renews it, Claude is connected again. Sign out of Claude Code there.";
}

/** Whether a sign-in that connects nothing now would connect the provider again by itself. */
export const mayComeBack = (provider: SignInProvider): boolean => provider === "anthropic" && anthropicCliSignIn() === "ended";

/** Sign out. Throws StillConnectedError when something else still holds a sign-in of the provider. */
export async function signOut(provider: SignInProvider): Promise<void> {
  if (borrowsASignIn()) throw new StillConnectedError(signOutObstacle(provider)!);
  endSignIns(provider);
  SIGN_OUTS[provider].forget();
  resolveSignInNotices(provider); // it is not lost, it was given up
  logger.info(`${provider} signed out`);
  const left = await SIGN_OUTS[provider].endOthers();
  if (left) throw new StillConnectedError(left);
}
