/**
 * The AI providers this computer is connected to, for the paired phone's
 * Settings (the shapes are agentxos' ai-connections.ts): the list, and a
 * subscription sign-in for one that is not connected or whose sign-in was lost.
 *
 * The phone opens the provider's page in its own browser and sends back what
 * the user copied there; the flow, its PKCE verifier and state stay in
 * src/auth/. Only the owner reaches this, never the agent (rbac-agent-denials.ts),
 * and the phone only the paths in device-paths.ts. A connected provider is
 * never replaced from here, and no API key is taken. What was pasted holds a
 * live code, and a flow's error can hold the provider's reply, so neither is
 * logged or answered: each refusal is one of the sentences below.
 */
import type { IncomingMessage } from "node:http";
import { cameThroughPhoneTunnel } from "../broker-transport/phone-tunnel-marker.js";
import {
  AI_CONNECTIONS_PATH, parseAiSignInFinish, type AiSignInRefusal, type AiSignInStart,
} from "../broker-transport/vendor/index.js";
import { WrongPasteError } from "../auth/loopback-callback.js";
import { PendingSignIns, SIGN_IN_TTL_MS } from "../auth/pending-sign-ins.js";
import type { SignInProvider } from "../auth/sign-in-notice.js";
import { inboxAiConnectedFromPhone } from "../inbox/producers.js";
import { createLogger } from "../logger.js";
import { aiConnections, isAiConnected, phoneSignInOf } from "../providers/ai-connections.js";
import type { RouteHandler, ServerContext } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import {
  finishClaudeSignIn, finishXaiSignIn, startChatGptSignIn, startClaudeSignIn, startXaiSignIn, type SignInCtx,
} from "./bridges/auth/sign-in-flows.js";

const logger = createLogger("routes.ai-connections");

const SIGN_IN = /^\/api\/ai-connections\/([a-z-]+)\/sign-in(\/finish)?$/;
/** Longer than any code or redirect address. */
const MAX_PASTED_CHARS = 8192;

interface SignInFlow {
  start(ctx: SignInCtx): Promise<string>;
  finish(ctx: SignInCtx, pasted: string): Promise<void>;
  /** Forget it, so that nothing pasted later can finish it. */
  cancel(): Promise<void>;
}

const FLOWS: Record<SignInProvider, SignInFlow> = {
  anthropic: {
    start: async () => (await startClaudeSignIn()).authUrl,
    finish: finishClaudeSignIn,
    cancel: async () => (await import("../auth/anthropic-login.js")).cancelAnthropicCliOAuth(),
  },
  codex: {
    async start(ctx) {
      const { authUrl, ready } = await startChatGptSignIn(ctx, { timeoutMs: SIGN_IN_TTL_MS });
      await ready;
      return authUrl;
    },
    // What follows a sign-in is done where it was started, as its result comes in.
    finish: async (_ctx, pasted) => (await import("../auth/index.js")).pasteOAuthRedirect(pasted),
    cancel: async () => (await import("../auth/index.js")).cancelOAuthLogin(),
  },
  xai: {
    start: async (ctx) => (await startXaiSignIn(ctx)).authUrl,
    finish: finishXaiSignIn,
    cancel: async () => (await import("../auth/xai-login.js")).cancelXaiLogin(),
  },
};

const pending = new PendingSignIns();
const starting = new Set<SignInProvider>();

interface Answer { status: number; body: AiSignInStart | { ok: true } | { error: string; code?: AiSignInRefusal } }

const refuse = (status: number, error: string, code?: AiSignInRefusal): Answer => ({ status, body: { error, ...(code ? { code } : {}) } });
const alreadyConnected = (label: string): Answer =>
  refuse(409, `${label} is already connected. To change that, use Settings → Account on your computer.`, "already_connected");
const EXPIRED = refuse(410, "This sign-in has ended. Start again.", "expired");

type PhoneSignIn = NonNullable<ReturnType<typeof phoneSignInOf>>;
const credentialCtx = (ctx: ServerContext) => ({ secretsStore: ctx.secretsStore, configOpenAIKey: ctx.config.openaiApiKey });

async function start({ provider, label, finish }: PhoneSignIn, ctx: ServerContext): Promise<Answer> {
  if (isAiConnected(provider, credentialCtx(ctx))) return alreadyConnected(label);
  // Two at once would leave the id of one with the flow of the other.
  if (starting.has(provider)) return refuse(409, "This sign-in is already starting. Try again in a moment.");
  starting.add(provider);
  try {
    const authUrl = await FLOWS[provider].start(ctx);
    return { status: 200, body: { ...pending.begin(provider), authUrl, finish } };
  } catch (e) {
    // Before anything was pasted: no code is in it.
    logger.warn(`${provider} sign-in could not start: ${(e as Error).message}`);
    return refuse(502, `Your computer couldn't start the ${label} sign-in. Check its internet connection, close any other sign-in open there, then try again.`, "unavailable");
  } finally {
    starting.delete(provider);
  }
}

async function finish({ provider, label }: PhoneSignIn, req: IncomingMessage, ctx: ServerContext): Promise<Answer> {
  const body = parseAiSignInFinish(await safeParseBody(req));
  if (body === null) return refuse(400, "signInId and pasted are required");
  const { signInId, pasted } = body;
  if (isAiConnected(provider, credentialCtx(ctx))) return alreadyConnected(label);
  const turn = pending.takeTry(provider, signInId);
  if (turn === "busy") return refuse(409, "Your computer is still checking the last try. Wait a moment.");
  if (turn === "gone") return EXPIRED;
  try {
    if (pasted.length > MAX_PASTED_CHARS) throw new WrongPasteError("too long");
    await FLOWS[provider].finish(ctx, pasted);
  } catch (e) {
    if (e instanceof WrongPasteError) {
      if (pending.tryAgain(provider, signInId)) return refuse(400, "That isn't from this sign-in. Copy it again and paste all of it.", "wrong_paste");
      await FLOWS[provider].cancel();
      return EXPIRED;
    }
    // A code works once, so a refused one ends the sign-in. One started meanwhile goes on.
    if (pending.end(provider, signInId)) await FLOWS[provider].cancel();
    logger.warn(`${provider} sign-in from the phone was not accepted`);
    return refuse(502, `${label} did not accept this sign-in. Start again.`, "not_accepted");
  }
  pending.end(provider, signInId);
  if (cameThroughPhoneTunnel(req)) inboxAiConnectedFromPhone(label);
  return { status: 200, body: { ok: true } };
}

export const handleAiConnectionRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const isList = method === "GET" && url.pathname === AI_CONNECTIONS_PATH;
  const signIn = method === "POST" ? SIGN_IN.exec(url.pathname) : null;
  if (!isList && !signIn) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "Only the owner sees and connects AI providers, in Settings → Account or from the paired phone." }); return true; }
  if (!signIn) { json(200, { providers: aiConnections(credentialCtx(ctx)) }); return true; }

  const how = phoneSignInOf(signIn[1]!);
  if (!how) { json(404, { error: "This one is connected on your computer, in Settings → Account." }); return true; }
  const answer = signIn[2] ? await finish(how, req, ctx) : await start(how, ctx);
  json(answer.status, answer.body);
  return true;
};
