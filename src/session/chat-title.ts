import { classifyJson } from "../classifiers/classify-conveniences.js";
import { createLogger } from "../logger.js";
import { userAuthoredRequest } from "../slash-commands.js";
import type { Session } from "../types.js";

// A chat's title.
//
// A chat is listed the moment its first message is sent, so it is first named
// from what the user typed (titleFromFirstMessage). Once the first reply is in,
// the model names it from the exchange (nameChatFromFirstExchange): the first
// words of a message are often not what the chat is about. The owner asked for
// this on 2026-12-12.
//
// The model's name replaces only the first-message title. A chat the user
// renamed, or one the app named when it made it (a peer thread, an app's chat,
// a chat started from another), keeps its title: its title no longer equals
// the first-message title, which is the whole test.
//
// The naming call runs on the model the user is on (classifiers/
// classify-with-llm.ts), so it covers Claude, Codex, OpenAI and Ollama/local.
// On xAI, Gemini and custom endpoints that helper returns null, and there the
// chat keeps its first-message title: a wrong provider is not called for it.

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

const SYSTEM_PROMPT = `You name chats in a chat app's sidebar. Given the first message of a chat and the reply to it, write a short title that says what the chat is about: 2 to 6 words, in the language of the user's message, sentence case, no quotes, no trailing period, no emoji. Name the topic, not the greeting or the request's wording ("Invoice total is wrong", not "Can you look at this").

Reply with ONLY a JSON object: {"title": "<the title>"}.`;

/** The title the model wrote, cleaned, or null when it is unusable. */
export function cleanModelTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.replace(/[\r\n]+/g, " ").trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").replace(/\.$/, "").trim();
  if (!title || title.length > MAX_TITLE_CHARS) return null;
  return title;
}

type NameFn = (args: { userMessage: string; reply: string }) => Promise<string | null>;

async function nameWithModel(args: { userMessage: string; reply: string }): Promise<string | null> {
  const result = await classifyJson<{ title: string }>({
    category: "chat-title",
    role: "routing",
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: `First message:\n${args.userMessage.slice(0, EXCERPT_CHARS)}\n\nReply:\n${args.reply.slice(0, EXCERPT_CHARS)}`,
    envDisableVar: "LAX_LLM_CHAT_TITLE",
    validate: (parsed) => {
      const title = cleanModelTitle((parsed as { title?: unknown } | null)?.title);
      return title ? { title } : null;
    },
  });
  return result?.title ?? null;
}

function firstUserText(session: Session): string | null {
  const users = session.messages.filter((m) => m.role === "user");
  if (users.length !== 1) return null;
  return typeof users[0].content === "string" ? users[0].content : null;
}

/**
 * After a chat's first reply: name it from the exchange, when its title is
 * still the first-message one. Never throws; a failed call leaves the title.
 */
export async function nameChatFromFirstExchange(args: {
  session: Session;
  reply: string;
  save: (session: Session) => unknown;
  name?: NameFn;
}): Promise<void> {
  const { session, reply } = args;
  const first = firstUserText(session);
  if (first === null || !reply.trim()) return;
  const autoTitle = titleFromFirstMessage(first);
  if (session.title !== autoTitle) return;
  try {
    const title = await (args.name ?? nameWithModel)({ userMessage: userAuthoredRequest(first), reply });
    // Renamed while the call ran: the user's name stands.
    if (!title || session.title !== autoTitle) return;
    session.title = title;
    await args.save(session);
  } catch (e) {
    logger.warn(`naming the chat failed: ${(e as Error).message}; it keeps its first-message title`);
  }
}
