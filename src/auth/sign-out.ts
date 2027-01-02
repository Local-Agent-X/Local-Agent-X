/**
 * Signing this computer out of a model subscription, the same for every button and route
 * that does it: Settings on this computer and the paired phone. Nothing that was under way
 * for the provider stores afterwards: a waiting sign-in ends, and a code or a renewal the
 * provider is still answering is dropped (sign-in-flow.ts watchSignOut).
 *
 * ChatGPT and Grok are signed out when their own stored sign-in is gone. A Codex or Grok
 * command line signed in by itself is left alone: no chat runs on it. An xAI API key is no
 * sign-in and stays. Claude also runs on Claude Code's own sign-in when it has none here
 * (anthropicCliSignIn), so that one is signed out with it.
 */
import { exec } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { delimiter } from "node:path";
import { promisify } from "node:util";
import { knownNpmGlobalBin, npmAugmentedEnv, resolveNpmGlobalBin } from "../anthropic-client/cli-path.js";
import { getAuthPath } from "../config.js";
import { resolveSignInNotices } from "../inbox/producers.js";
import { createLogger } from "../logger.js";
import { forgetProviderUsage } from "../providers/usage-windows.js";
import { programOnPath } from "../tools/shell-path.js";
import { cancelAnthropicCliOAuth } from "./anthropic-login.js";
import { anthropicCliSignIn, deleteAnthropicTokens } from "./anthropic.js";
import { cancelOAuthLogin } from "./index.js";
import { noteSignedOut } from "./sign-in-flow.js";
import type { SignInProvider } from "./sign-in-notice.js";
import { borrowsASignIn } from "./storage.js";
import { cancelXaiLogin } from "./xai-login.js";
import { deleteXaiTokens } from "./xai.js";

const logger = createLogger("auth-sign-out");

/** What was stored here is gone, and the provider still answers through something else: `message` says what. */
export class StillConnectedError extends Error {}

interface SignOut {
  /** Give up the sign-in that waits. */
  cancel(): void;
  /** Remove the sign-in stored here. */
  forget(): void;
}

const SIGN_OUTS: Record<SignInProvider, SignOut> = {
  anthropic: { cancel: cancelAnthropicCliOAuth, forget: deleteAnthropicTokens },
  codex: {
    cancel: cancelOAuthLogin,
    forget() {
      const path = getAuthPath();
      if (existsSync(path)) unlinkSync(path);
      forgetProviderUsage("codex");
    },
  },
  xai: { cancel: cancelXaiLogin, forget: deleteXaiTokens },
};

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

/** Sign out. Throws StillConnectedError when the provider goes on answering through something else. */
export async function signOut(provider: SignInProvider): Promise<void> {
  if (borrowsASignIn()) throw new StillConnectedError(signOutObstacle(provider)!);
  endSignIns(provider);
  SIGN_OUTS[provider].forget();
  resolveSignInNotices(provider); // it is not lost, it was given up
  logger.info(`${provider} signed out`);
  if (provider !== "anthropic") return;
  // One that ran out too: Claude Code renews it, and Claude would be connected again.
  if (anthropicCliSignIn() !== "none") {
    await signOutOfClaudeCode().catch((e: Error) => logger.warn(`Claude Code could not be signed out: ${e.message}`));
  }
  const obstacle = signOutObstacle(provider);
  if (obstacle) throw new StillConnectedError(obstacle);
  if (anthropicCliSignIn() === "usable") {
    throw new StillConnectedError("Claude Code on your computer could not be signed out, and Claude is still connected through it. Sign out of Claude Code there.");
  }
}
