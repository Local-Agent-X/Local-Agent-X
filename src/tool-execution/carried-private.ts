/**
 * What a call in a chat restricted after a leak would carry, for
 * restricted-call-gate.ts. Stricter than the gates every call meets: a site the
 * owner trusts, a password they typed and a place they named excuse nothing
 * here, since the agent may be working for whoever planted the leak. Private
 * text, a password or key, or a leaked marker refuses the call, whoever says
 * yes. What cannot be read is said on the card, by name.
 *
 * It finds text as the registries find it: words the agent retold in its own
 * way, or a picture of them, it does not know. A file is unread when its format
 * keeps its words encoded (a PDF, an RTF, an Office file, an archive, a picture)
 * or its bytes are no text; what is found in it all the same still refuses. In
 * a file or an argument that is text, words written as codes (\uXXXX escapes,
 * HTML entities), backwards or with spaces between their letters are not found,
 * and nothing says so. Nor are words in base64 that is broken into lines, or in
 * quoted-printable that spells each letter as its code (=59=6F=75).
 */
import { basename } from "node:path";
import type { OpenPage } from "../browser/filled-fields.js";
import { findPrivateContent } from "../data-lineage/private-content.js";
import { findTaintInPayload } from "../data-lineage/index.js";
import { referencedSecretNames } from "../secret-destination-gate.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { namesCredential, secretsWithEffect } from "../security/secrets/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { checkCanariesInPayload, recordCanaryExfilAudit } from "../threat/canaries.js";
import { PAGE_ACTING_ACTIONS } from "../tools/browser-tools/action-tables.js";
import { checkAttachmentPaths } from "../tools/http-egress-guard.js";
import { looksLikeAKey, MOST_AT_ONCE, MOST_SEARCHED, readFileCarried, searchLargeFile, sizeOf, TOO_LARGE } from "./carried-file.js";
import type { ToolCallContext } from "./context.js";
import { quotedName } from "./card-words.js";
import { egressPayload } from "./egress-payload.js";
import { isInternalArgKey, withoutInternalArgs } from "./internal-args.js";
import { UnreadableClipboardError } from "./private-content-computer.js";
import { payloadOf, type PrivateGateDeps } from "./private-content-destinations.js";
import { personalDocumentPath } from "./private-read-record.js";
import { carriedWords, passwordsTyped, type TypedWords } from "./typed-passwords.js";

/** What reading the formats of a call's files and searching the words in them may
 *  take, all of it together. Past that the search of their plain bytes stands, and
 *  none of them counts as read. */
export const FORMATS_TIME = { ms: 4_000 };
/** Words are searched this many at a time, with a look at the clock in between. */
const WORDS_AT_ONCE = 256 * 1024;

export interface Carried {
  /** What it carries that never leaves, in the words of the refusal. */
  refused: string | null;
  /** What could not be checked, in the words of the card. */
  unread: string[];
  /** Is each of those a genuine picture or video, read but for what it shows? */
  onlyMedia: boolean;
  /** What only the owner can tell, as a sentence for the card, or "". */
  doubt: string;
  /** The files it takes, as they are now. */
  contents: string[];
}

/** What a field may be called that holds a password, beyond namesCredential's
 *  names; a form's own anti-forgery value is not the owner's secret. */
const holdsPassword = (name: string): boolean => (namesCredential(name) || /^(pw|pwd)$/i.test(name)) && !/[cx]srf/i.test(name);

/** A field named for a password or key, with something in it, anywhere in the
 *  arguments, a JSON or form body's own fields included. */
function fillsCredentialField(value: unknown, name = ""): boolean {
  if (Array.isArray(value)) return value.some((one) => fillsCredentialField(one, name));
  if (value && typeof value === "object") {
    const field = value as Record<string, unknown>;
    if (typeof field.name === "string" && typeof field.value === "string" && field.value !== "" && holdsPassword(field.name)) return true;
    return Object.entries(field).some(([key, one]) => !isInternalArgKey(key) && fillsCredentialField(one, key));
  }
  if (typeof value !== "string" || value === "") return false;
  if (holdsPassword(name)) return true;
  if (/^\s*[[{]/.test(value)) {
    try { return fillsCredentialField(JSON.parse(value)); } catch { /* not JSON: judged as text */ }
  }
  const query = value.includes("?") ? value.slice(value.indexOf("?") + 1) : value;
  return /^[^\s=&]+=/.test(query) && [...new URLSearchParams(query)].some(([key, one]) => one !== query && fillsCredentialField(one, key));
}

/** A secret of the vault handed over by its name. */
function namesVaultEntry(value: unknown, arg = ""): boolean {
  if (typeof value === "string") return /secret/i.test(arg) && getSecretsStoreSingleton()?.has(value.trim()) === true;
  return !!value && typeof value === "object" && Object.entries(value).some(([key, one]) => namesVaultEntry(one, Array.isArray(value) ? arg : key));
}

/** Looks through one text after another for what never leaves. */
class Search {
  /** Did one hold a word or code that could be a password? */
  doubt = false;
  private readonly sessionId: string;
  private readonly typed: TypedWords;
  constructor(private readonly ctx: ToolCallContext) { this.sessionId = ctx.sessionId || "default"; this.typed = passwordsTyped(ctx, this.sessionId); }

  /** `unlike`: readings of bytes that are no text. `args`: the arguments as one text,
   *  the first time, when what they name is looked at too. */
  find(texts: readonly string[], unlike: readonly string[], args?: string): string | null {
    const { ctx, sessionId } = this, text = [...texts, ...unlike].join("\n");
    if (checkCanariesInPayload(sessionId, text)) {
      recordCanaryExfilAudit(sessionId, ctx.tc.name);
      return "one of the hidden markers that reveal a leak";
    }
    if (args !== undefined && (referencedSecretNames(args).length > 0 || namesVaultEntry(withoutInternalArgs(ctx.args)) || TOOL_POLICIES[ctx.tc.name]?.signsInWithVault)) return "a password or key saved in your vault";
    // Bytes that are no text hold random-looking runs of their own.
    if (looksLikeAKey(texts.join("\n"))
      || secretsWithEffect(unlike.join("\n"), "refuse:bytes").length > 0
      || (args !== undefined && fillsCredentialField(withoutInternalArgs(ctx.args)))) return "what looks like a password or key";
    if (carriedWords([...texts, ...unlike], this.typed.passwords)) return "a password you typed in this chat";
    if (findPrivateContent(sessionId, text).length > 0 || findTaintInPayload(sessionId, text).length > 0) return "private text the agent read";
    this.doubt ||= carriedWords([...texts, ...unlike], this.typed.unsure);
    return null;
  }

  /** The words of the files' formats: what was found, or
   *  whether `until` came before their end. */
  inWords(words: readonly string[], until: number): { found: string | null; late: boolean } {
    for (let at = 0; at < words.length;) {
      if (performance.now() > until) return { found: null, late: true };
      const some: string[] = [];
      for (let size = 0; at < words.length && size < WORDS_AT_ONCE; at++) { some.push(words[at]); size += words[at].length; }
      const found = this.find([], some);
      if (found) return { found, late: false };
    }
    return { found: null, late: false };
  }
}

/** `page`: the page a browser call acts on, null when there is none or it
 *  would not be read. */
export async function carriedPrivate(ctx: ToolCallContext, page: OpenPage | null, deps: PrivateGateDeps): Promise<Carried> {
  const sessionId = ctx.sessionId || "default", unread: string[] = [], contents: string[] = [], unlike: string[] = [], words: string[] = [], large: number[] = [];
  const refusedFor = (refused: string): Carried => ({ refused, unread, onlyMedia: false, doubt: "", contents });
  let media = 0;
  const { text, attachmentPaths } = egressPayload(ctx.tc.name, ctx.args, sessionId);
  const texts = [text];
  try { texts.push(await payloadOf(ctx, deps)); } catch (e) {
    if (!(e instanceof UnreadableClipboardError)) throw e;
    unread.push("what is on the clipboard");
  }
  const sizes = attachmentPaths.map(sizeOf);
  if (sizes.some((size) => (size ?? 0) > MOST_SEARCHED)) return refusedFor(TOO_LARGE);
  if (attachmentPaths.length > 0 && checkAttachmentPaths(ctx.tc.name, attachmentPaths, sessionId)) return refusedFor("a file that holds passwords or keys");
  const until = performance.now() + FORMATS_TIME.ms;
  for (const [i, path] of attachmentPaths.entries()) {
    if ((sizes[i] ?? 0) > MOST_AT_ONCE) large.push(i);
    const inFile = sizes[i] === null || large.includes(i) ? null : await readFileCarried(ctx, path, until);
    contents.push(inFile?.digest ?? "");
    if (!inFile?.whole) unread.push(`the file ${quotedName(basename(path))}`);
    if (inFile?.media) media++;
    if (inFile?.readsAsText && personalDocumentPath(path, sessionId)) return refusedFor("one of your own documents");
    if (inFile) { (inFile.readsAsText ? texts : unlike).push(inFile.text); words.push(...inFile.words); }
  }
  if (ctx.tc.name === "browser" && PAGE_ACTING_ACTIONS.has(String(ctx.args.action ?? "").toLowerCase())) {
    if (page?.password) return refusedFor("a password filled in on the page");
    texts.push(...(page?.filled ?? []));
    if (!page || page.unread) unread.push("what is filled in on the page");
    if (page?.file) unread.push("a file already chosen on the page");
  }
  if (TOOL_POLICIES[ctx.tc.name]?.category === "computer") unread.push("what is in the window it acts on");
  // The search of what is plain has a limit in its size, and takes nothing from this one.
  const from = performance.now(), search = new Search(ctx), refused = search.find(texts, unlike, text);
  if (refused) return refusedFor(refused);
  const { found, late } = search.inWords(words, until + performance.now() - from);
  if (found) return refusedFor(found);
  for (const i of large) {
    const path = attachmentPaths[i], searched = await searchLargeFile(path, (piece, readsAsText) => (readsAsText ? search.find([piece], []) : search.find([], [piece])));
    if (searched?.refused) return refusedFor(searched.refused);
    if (searched?.readsAsText && personalDocumentPath(path, sessionId)) return refusedFor("one of your own documents");
    contents[i] = searched?.digest ?? "";
  }
  const doubt = search.doubt ? " It carries a word or code you typed in this chat that could be a password: check that it is not one." : "";
  return { refused: null, unread, onlyMedia: !late && unread.length === media, doubt, contents };
}
