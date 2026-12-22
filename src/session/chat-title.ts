import { classifyJson } from "../classifiers/classify-conveniences.js";
import { userAuthoredRows } from "../harness-rows.js";
import { createLogger } from "../logger.js";
import { userAuthoredRequest } from "../slash-commands.js";
import type { Session } from "../types.js";

// A chat's title.
//
// A chat is listed the moment its first message is sent, so it is first named
// from what the user typed (titleFromFirstMessage). Once a reply is in, the
// model names it (nameChatAfterReply): the first words of a message are often
// not what the chat is about. The owner asked for this on 2026-12-12.
//
// A reply that gives no name (a greeting with no topic yet, a stopped first
// turn, a call that timed out) leaves the chat to be named after a later one.
//
// The model's name replaces only the first-message title. A chat the user
// renamed, or one the app named when it made it (a peer thread, an app's chat,
// a chat started from another), keeps its title: its title no longer equals
// the first-message title, which is the whole test.
//
// The naming call runs on the model the user is on (classifiers/
// classify-with-llm.ts), so it covers Claude, Codex, OpenAI, xAI and
// Ollama/local. On Gemini and custom endpoints that helper returns null, and
// there the chat keeps its first-message title: a wrong provider is not called
// for it.

const logger = createLogger("session.chat-title");

/** A chat's title from its first message, when nothing else named it: what
 *  the user typed, not a slash command's expansion ("**SLASH COMMAND** — The
 *  user invoked `/greenfield`..." named every /greenfield chat, 2026-11-25). */
export function titleFromFirstMessage(message: string): string {
  const typed = userAuthoredRequest(message);
  return typed.slice(0, 60) + (typed.length > 60 ? "..." : "");
}

const MAX_TITLE_CHARS = 60;
const EXCERPT_CHARS = 2000;

const SYSTEM_PROMPT = `You name chats in a chat app's sidebar. Given the first message of a chat and the latest reply in it, write a short title that says what the chat is about: 2 to 6 words, in the language of the user's message, sentence case, no quotes, no trailing period, no emoji. Name the topic, not the greeting or the request's wording ("Invoice total is wrong", not "Can you look at this").

Reply with ONLY a JSON object: {"title": "<the title>"}. If the chat is only a greeting or small talk so far and has no topic yet, reply {"title": null}.`;

/** The title the model wrote, cleaned, or null when it is unusable. */
export function cleanModelTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.replace(/[\r\n]+/g, " ").trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").replace(/\.$/, "").trim();
  if (!title || title.length > MAX_TITLE_CHARS) return null;
  return title;
}

interface Exchange {
  /** The chat's first message, as the user typed it. */
  userMessage: string;
  /** The message `reply` answers, when it is a later one. */
  latestMessage?: string;
  reply: string;
}
type NameFn = (args: Exchange) => Promise<string | null>;

function namingPrompt({ userMessage, latestMessage, reply }: Exchange): string {
  const parts = [`First message:\n${userMessage.slice(0, EXCERPT_CHARS)}`];
  if (latestMessage !== undefined) parts.push(`Latest message:\n${latestMessage.slice(0, EXCERPT_CHARS)}`);
  parts.push(`Reply:\n${reply.slice(0, EXCERPT_CHARS)}`);
  return parts.join("\n\n");
}

async function nameWithModel(args: Exchange): Promise<string | null> {
  const result = await classifyJson<{ title: string | null }>({
    category: "chat-title",
    role: "routing",
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: namingPrompt(args),
    envDisableVar: "LAX_LLM_CHAT_TITLE",
    validate: (parsed) => {
      const raw = (parsed as { title?: unknown } | null)?.title;
      if (raw === null) return { title: null };
      const title = cleanModelTitle(raw);
      return title ? { title } : null;
    },
  });
  return result?.title ?? null;
}

/** What the user typed in this chat, in order. The rows the harness saves in
 *  the user's role (recalled memory, the situational digest) are not theirs. */
function typedMessages(session: Session): string[] {
  return userAuthoredRows(session.messages)
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : ""));
}

/**
 * After a reply: name the chat from the exchange, when its title is still the
 * first-message one. Never throws; a failed call leaves the title.
 */
export async function nameChatAfterReply(args: {
  session: Session;
  reply: string;
  save: (session: Session) => unknown;
  name?: NameFn;
}): Promise<void> {
  const { session, reply } = args;
  const typed = typedMessages(session);
  if (!typed[0] || !reply.trim()) return;
  const autoTitle = titleFromFirstMessage(typed[0]);
  if (session.title !== autoTitle) return;
  try {
    const title = await (args.name ?? nameWithModel)({
      userMessage: userAuthoredRequest(typed[0]),
      ...(typed.length > 1 ? { latestMessage: userAuthoredRequest(typed[typed.length - 1]) } : {}),
      reply,
    });
    // Renamed while the call ran: the user's name stands.
    if (!title || session.title !== autoTitle) return;
    session.title = title;
    await args.save(session);
  } catch (e) {
    logger.warn(`naming the chat failed: ${(e as Error).message}; it keeps its first-message title`);
  }
}
