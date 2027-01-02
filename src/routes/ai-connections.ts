/**
 * The AI providers this computer is connected to, for the paired phone's
 * Settings (the shapes are agentxos' ai-connections.ts): the list, and a
 * subscription sign-in for one that is not connected or whose sign-in was lost,
 * and signing out of one.
 *
 * The phone opens the provider's page in its own browser and sends back what
 * the user copied there; the flow, its PKCE verifier and state stay in
 * src/auth/, and one begun on this computer is never finished or cancelled from
 * here. Only the owner reaches this, never the agent (rbac-agent-denials.ts),
 * and the phone only the paths in device-paths.ts. A connected provider is
 * never replaced by a sign-in, also when it was connected while one here was
 * under way: it is disconnected first, as its button in Settings does
 * (signOutOf), and only when that really disconnects it. No API key is taken or
 * removed. What was pasted holds a
 * live code, and a flow's error can hold the provider's reply, so neither is
 * logged or answered: each refusal is one of the sentences below.
 */
import type { IncomingMessage } from "node:http";
import { cameThroughPhoneTunnel } from "../broker-transport/phone-tunnel-marker.js";
import {
  AI_CONNECTIONS_PATH, parseAiSignInCancel, parseAiSignInFinish, type AiSignInRefusal, type AiSignInStart,
} from "../broker-transport/vendor/index.js";
import { WrongPasteError } from "../auth/loopback-callback.js";
import { PendingSignIns, SIGN_IN_TTL_MS } from "../auth/pending-sign-ins.js";
import { SignInBusyError, SignInEndedError, type SignInStartOptions, type StartedSignIn } from "../auth/sign-in-flow.js";
import type { SignInProvider } from "../auth/sign-in-notice.js";
import { endSignIns, mayComeBack, signOutObstacle, StillConnectedError } from "../auth/sign-out.js";
import { inboxAiConnectedFromPhone, inboxAiDisconnectedFromPhone } from "../inbox/producers.js";
import { createLogger } from "../logger.js";
import { aiConnection, aiConnections, isAiConnected, phoneSignInOf } from "../providers/ai-connections.js";
import type { RouteHandler, ServerContext } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import {
  finishClaudeSignIn, finishXaiSignIn, signOutOf, startChatGptSignIn, startClaudeSignIn, startXaiSignIn, type SignInCtx,
} from "./bridges/auth/sign-in-flows.js";

const logger = createLogger("routes.ai-connections");

const SIGN_IN = /^\/api\/ai-connections\/([a-z-]+)\/sign-in(?:\/(finish|cancel))?$/;
const DISCONNECT = /^\/api\/ai-connections\/([a-z-]+)\/disconnect$/;
/** Longer than any code or redirect address. */
const MAX_PASTED_CHARS = 8192;

interface SignInFlow {
  start(ctx: SignInCtx, opts: SignInStartOptions): Promise<StartedSignIn>;
  finish(ctx: SignInCtx, pasted: string, flow: string): Promise<void>;
  /** Forget it and let its port go; any other that took its place stays. */
  cancel(flow: string): Promise<void>;
}

const FLOWS: Record<SignInProvider, SignInFlow> = {
  anthropic: {
    start: (_ctx, opts) => startClaudeSignIn(opts),
    finish: finishClaudeSignIn,
    cancel: async (flow) => (await import("../auth/anthropic-login.js")).cancelAnthropicCliOAuth(flow),
  },
  codex: {
    async start(ctx, opts) {
      const { authUrl, flow, ready } = await startChatGptSignIn(ctx, { timeoutMs: SIGN_IN_TTL_MS, ...opts });
      await ready;
      return { authUrl, flow };
    },
    // What follows a sign-in is done where it was started, as its result comes in.
    finish: async (_ctx, pasted, flow) => (await import("../auth/index.js")).pasteOAuthRedirect(pasted, flow),
    cancel: async (flow) => (await import("../auth/index.js")).cancelOAuthLogin(flow),
  },
  xai: {
    start: startXaiSignIn,
    finish: finishXaiSignIn,
    cancel: async (flow) => (await import("../auth/xai-login.js")).cancelXaiLogin(flow),
  },
};

const pending = new PendingSignIns();
const starting = new Set<SignInProvider>();

interface Answer { status: number; body: AiSignInStart | { ok: true } | { error: string; code?: AiSignInRefusal } }

const refuse = (status: number, error: string, code?: AiSignInRefusal): Answer => ({ status, body: { error, ...(code ? { code } : {}) } });
const alreadyConnected = (label: string): Answer =>
  refuse(409, `${label} is already connected. To change that, use Settings → AI & Models on your computer.`, "already_connected");
const BUSY = refuse(409, "Your computer is still finishing another try at this sign-in. Wait a moment.");
const EXPIRED = refuse(410, "This sign-in has ended. Start again.", "expired");

type PhoneSignIn = NonNullable<ReturnType<typeof phoneSignInOf>>;
const credentialCtx = (ctx: ServerContext) => ({ secretsStore: ctx.secretsStore, configOpenAIKey: ctx.config.openaiApiKey });

async function start({ provider, label, finish }: PhoneSignIn, ctx: ServerContext): Promise<Answer> {
  if (isAiConnected(provider, credentialCtx(ctx))) return alreadyConnected(label);
  // That try may be about to connect it, and a new flow would end it.
  if (pending.isTrying(provider)) return BUSY;
  // Two at once would leave the id of one with the flow of the other.
  if (starting.has(provider)) return refuse(409, "This sign-in is already starting. Try again in a moment.");
  starting.add(provider);
  try {
    const { authUrl, flow } = await FLOWS[provider].start(ctx, {
      mayStore: () => !isAiConnected(provider, credentialCtx(ctx)),
      waitsItsTurn: true, // the computer may be finishing its own right now
    });
    return { status: 200, body: { ...pending.begin(provider, flow), authUrl, finish } };
  } catch (e) {
    if (e instanceof SignInBusyError) return BUSY;
    // Before anything was pasted: no code is in it.
    logger.warn(`${provider} sign-in could not start: ${(e as Error).message}`);
    return refuse(502, `Your computer couldn't start the ${label} sign-in. Check its internet connection, close any other sign-in open there, then try again.`, "unavailable");
  } finally {
    starting.delete(provider);
  }
}

/** The phone gives a sign-in up, if it is still waiting. */
async function leave(provider: SignInProvider, signInId: string): Promise<void> {
  const flow = pending.leave(provider, signInId);
  if (flow) await FLOWS[provider].cancel(flow);
}

async function cancel({ provider }: PhoneSignIn, req: IncomingMessage): Promise<Answer> {
  const body = parseAiSignInCancel(await safeParseBody(req));
  if (body === null) return refuse(400, "signInId is required");
  await leave(provider, body.signInId);
  return { status: 200, body: { ok: true } };
}

async function finish({ provider, label }: PhoneSignIn, req: IncomingMessage, ctx: ServerContext): Promise<Answer> {
  const body = parseAiSignInFinish(await safeParseBody(req));
  if (body === null) return refuse(400, "signInId and pasted are required");
  const { signInId, pasted } = body;
  if (isAiConnected(provider, credentialCtx(ctx))) {
    await leave(provider, signInId);
    return alreadyConnected(label);
  }
  const turn = pending.takeTry(provider, signInId);
  if (turn === "busy") return BUSY;
  if (turn === "gone") return EXPIRED;
  try {
    if (pasted.length > MAX_PASTED_CHARS) throw new WrongPasteError("too long");
    await FLOWS[provider].finish(ctx, pasted, turn.flow);
  } catch (e) {
    if (e instanceof WrongPasteError && pending.tryAgain(provider, signInId)) {
      return refuse(400, "That isn't from this sign-in. Copy it again and paste all of it.", "wrong_paste");
    }
    // Out of tries, or a code was refused, and one works once.
    pending.end(provider, signInId);
    await FLOWS[provider].cancel(turn.flow);
    if (isAiConnected(provider, credentialCtx(ctx))) return alreadyConnected(label);
    if (e instanceof WrongPasteError || e instanceof SignInEndedError) return EXPIRED;
    logger.warn(`${provider} sign-in from the phone was not accepted`);
    return refuse(502, `${label} did not accept this sign-in. Start again.`, "not_accepted");
  }
  pending.end(provider, signInId);
  if (cameThroughPhoneTunnel(req)) inboxAiConnectedFromPhone(label);
  return { status: 200, body: { ok: true } };
}

/** Sign out of the subscription. Nothing else is switched to another AI for it. */
async function disconnect({ provider, label }: PhoneSignIn, req: IncomingMessage, ctx: ServerContext): Promise<Answer> {
  const { state, method } = aiConnection(provider, credentialCtx(ctx));
  if (method !== "subscription" || (state === "not_connected" && !mayComeBack(provider))) {
    endSignIns(provider);
    return { status: 200, body: { ok: true } };
  }
  const obstacle = signOutObstacle(provider);
  if (obstacle) return refuse(409, obstacle);
  const isConnected = () => isAiConnected(provider, credentialCtx(ctx));
  const tellComputer = () => { if (cameThroughPhoneTunnel(req)) inboxAiDisconnectedFromPhone(label, isConnected()); };
  try {
    await signOutOf(ctx, provider);
  } catch (e) {
    if (e instanceof StillConnectedError) {
      if (!isConnected()) tellComputer();
      return refuse(409, e.message);
    }
    logger.error(`${provider} could not be signed out: ${(e as Error).message}`);
    return refuse(500, `Your computer couldn't disconnect ${label}. Try again, or disconnect it in Settings → AI & Models on your computer.`);
  }
  tellComputer();
  return { status: 200, body: { ok: true } };
}

export const handleAiConnectionRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const isList = method === "GET" && url.pathname === AI_CONNECTIONS_PATH;
  const signIn = method === "POST" ? SIGN_IN.exec(url.pathname) : null;
  const signOut = method === "POST" ? DISCONNECT.exec(url.pathname) : null;
  if (!isList && !signIn && !signOut) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "Only the owner sees and connects AI providers, in Settings → AI & Models or from the paired phone." }); return true; }
  const named = signIn ?? signOut;
  if (!named) { json(200, { providers: aiConnections(credentialCtx(ctx)) }); return true; }

  const how = phoneSignInOf(named[1]!);
  if (!how) { json(404, { error: "This one is connected on your computer, in Settings → AI & Models." }); return true; }
  const answer = !signIn ? await disconnect(how, req, ctx) : signIn[2] === "finish" ? await finish(how, req, ctx) : signIn[2] === "cancel" ? await cancel(how, req) : await start(how, ctx);
  json(answer.status, answer.body);
  return true;
};
