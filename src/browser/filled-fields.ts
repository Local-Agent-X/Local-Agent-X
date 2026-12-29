/**
 * What the page a session is on holds in its fields, in every frame of it: a
 * press sends what was filled in before it, which the press's own arguments
 * never say. Read for a chat restricted after a leak
 * (tool-execution/carried-private.ts), before the press.
 *
 * It runs where the look before a press runs (isolated-read.ts), beside the
 * page's own scripts, and what it could not read it says it could not. The
 * values stay in this process: they are checked, never shown or returned.
 * A hidden field is left out: nobody filled it in, and nearly every form
 * carries a random-looking one of the site's own.
 */
import type { Page } from "playwright";
import { readIn } from "./payment-page-script.js";
import { playwrightDocument, withChromiumPage, type PageDocument } from "./page-documents.js";
import { pageProtocol, viewProtocol } from "./page-protocol.js";
import { answerWithin } from "./isolated-read.js";

export interface OpenPage {
  /** Where the page is, or "" when there is none or it would not say. */
  url: string;
  /** Every value filled in on it. */
  filled: string[];
  /** A password field holds something. */
  password: boolean;
  /** A file was chosen in one of its fields. */
  file: boolean;
  /** Part of it that a person could type in did not answer. */
  unread: boolean;
}

/** For the whole page; a press waits this long at most. */
const PAGE_MS = 3_000;
/** A frame has this much less than what holds it, so that one still answers. */
const NESTED_MS = 200;
const MOST_CHARS = 1_000_000;

const FILLED = readIn(`
  const inputValue = getter(HTMLInputElement, "value"), inputType = getter(HTMLInputElement, "type"), filesOf = getter(HTMLInputElement, "files");
  const areaValue = getter(HTMLTextAreaElement, "value"), choice = getter(HTMLSelectElement, "value");
  const filled = [], frames = [], elements = [];
  let password = false, file = false, left = ${MOST_CHARS}, cut = false;
  const take = (v) => { const s = String(v || ""); if (!s) return; if (s.length > left) { cut = true; return; } left -= s.length; filled.push(s); };
  const walk = (root) => {
    for (const n of all(root, "*")) {
      const inside = shadowOf(n), tag = tagOf(n);
      if (inside) walk(inside);
      if (tag === "INPUT") {
        const type = inputType(n);
        if (type === "file") { const chosen = filesOf(n); file = file || !!chosen && chosen.length > 0; }
        else if (!/^(hidden|submit|button|image|reset|checkbox|radio)$/.test(type)) { const v = inputValue(n); if (type === "password" && v) password = true; take(v); }
      } else if (tag === "TEXTAREA") take(areaValue(n));
      else if (tag === "SELECT") take(choice(n));
      else if (/^(|true|plaintext-only)$/i.test(read(n, "contenteditable") ?? "false")) take(textOf(n));
      else if (isFrame(tag)) { elements.push(n); frames.push(wide(n) >= 40 && high(n) >= 12); }
    }
  };
  walk(own);
  if (getter(Document, "designMode")(own) === "on") take(textOf(bodyOf(own)));
  keep.frames = elements;
  return { url: String(location.href), filled, password, file, frames, cut };
`);

interface FilledRead { url: string; filled: string[]; password: boolean; file: boolean; frames: boolean[]; cut: boolean }

async function readDocument(document: PageDocument, by: number): Promise<OpenPage> {
  const raw = await document.run(FILLED) as FilledRead | null;
  if (!raw || !Array.isArray(raw.filled)) throw new Error("the page gave no answer");
  const inside = await Promise.all(raw.frames.map(async (takesInput, i): Promise<OpenPage | null> => {
    const look = async (): Promise<OpenPage | null> => {
      const inner = await document.frame(i);
      return inner && readDocument(inner, by - NESTED_MS);
    };
    return answerWithin(look(), by - NESTED_MS).catch(() => ({ url: "", filled: [], password: false, file: false, unread: takesInput }));
  }));
  const parts = inside.filter((part): part is OpenPage => part !== null);
  return {
    url: raw.url,
    filled: [...raw.filled, ...parts.flatMap((part) => part.filled)],
    password: raw.password || parts.some((part) => part.password),
    file: raw.file || parts.some((part) => part.file),
    unread: raw.cut || parts.some((part) => part.unread),
  };
}

/** What the page in external Chrome (or an in-app view, by its id) holds now.
 *  Throws when it does not answer. */
export async function readOpenPage(tab: Page | string): Promise<OpenPage> {
  const by = Date.now() + PAGE_MS;
  const read = async (): Promise<OpenPage> => {
    const protocol = typeof tab === "string" ? viewProtocol(tab) : await pageProtocol(tab);
    if (!protocol) return readDocument(playwrightDocument((tab as Page).mainFrame()), by);
    return withChromiumPage(protocol, async (open) => readDocument(await open(), by));
  };
  return answerWithin(read(), by);
}
