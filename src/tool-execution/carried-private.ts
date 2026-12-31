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
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { OpenPage } from "../browser/filled-fields.js";
import { findPrivateContent } from "../data-lineage/private-content.js";
import { findTaintInPayload } from "../data-lineage/index.js";
import { referencedSecretNames } from "../secret-destination-gate.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { encodesItsWords, namesCredential, scanForSecrets, secretsWithEffect, sendVerdict } from "../security/secrets/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { checkCanariesInPayload, recordCanaryExfilAudit } from "../threat/canaries.js";
import { PAGE_ACTING_ACTIONS } from "../tools/browser-tools/action-tables.js";
import { checkAttachmentPaths } from "../tools/http-egress-guard.js";
import type { ToolCallContext } from "./context.js";
import { quotedName } from "./card-words.js";
import { egressPayload } from "./egress-payload.js";
import { readGenuineMedia } from "./genuine-media.js";
import { isInternalArgKey, withoutInternalArgs } from "./internal-args.js";
import { UnreadableClipboardError } from "./private-content-computer.js";
import { payloadOf, type PrivateGateDeps } from "./private-content-destinations.js";
import { personalDocumentPath } from "./private-read-record.js";
import { carriedWords, passwordsTyped, type TypedWords } from "./typed-passwords.js";

const MOST_BYTES = 10 * 1024 * 1024;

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

interface InFile { text: string; /** What its format keeps packed or in pieces, put together. */ words: string[]; readsAsText: boolean; whole: boolean; media: boolean; digest: string }

/** What a file says. One with a zero byte in it does not read as text, and is
 *  named on the card, but what text it has is looked at all the same: a byte
 *  added to a letter must not hide the letter. `whole`: that text is all it says.
 *  `media`: that and what it shows is all it says (genuine-media.ts).
 *  Null when it can't be read. */
async function readFileCarried(ctx: ToolCallContext, path: string): Promise<InFile | null> {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { return null; /* missing or locked: named on the card as unread */ }
  const digest = createHash("sha256").update(bytes).digest("hex"), key = `${digest} ${path}`;
  const read = filesRead.get(ctx) ?? new Map<string, InFile>();
  filesRead.set(ctx, read);
  const before = read.get(key);
  if (before) return before;
  if (bytes.length > MOST_BYTES) return { words: [], text: "", readsAsText: false, whole: false, media: false, digest };
  // The search of its bytes stands by itself: what a format says can add to it.
  const plain: InFile = bytes.includes(0) ? { words: [], text: wordsInBytes(bytes), readsAsText: false, whole: false, media: false, digest }
    : { words: [], text: bytes.toString("utf-8"), readsAsText: true, whole: isUtf8(bytes) && !encodesItsWords(bytes), media: false, digest };
  const { genuine, words, notes } = await readGenuineMedia(path, bytes);
  const inFile = { ...plain, words, media: genuine && !looksLikeAKey(notes) };
  read.set(key, inFile);
  return inFile;
}

/** A call is judged up to three times, and its file read once for each content it
 *  has had. */
const filesRead = new WeakMap<ToolCallContext, Map<string, InFile>>();

/** Runs of readable text in bytes that are none. A picture is searched for the
 *  text hidden in it, not for what its own bytes happen to look like. */
const readableRuns = (text: string): string =>
  (text.replace(/[\0-\x08\x0e-\x1f]/g, "").match(/[^\x7f-\x9f\ufffd]{8,}/g) ?? []).join("\n");
/** The same of the wide readings, where any two bytes make some letter: writing
 *  stays in one block of scripts, noise jumps between them. The blocks are the
 *  alphabets, Chinese with Japanese, and Korean, each with its punctuation. */
const readableWide = (text: string): string =>
  (text.match(/[\t\n\r\u0020-\u007e\u00a0-\u206f]{8,}|[\t\n\r\u0020-\u007e\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]{8,}|[\t\n\r\u0020-\u007e\u3000-\u303f\uac00-\ud7a3]{8,}/g) ?? []).join("\n");

/** Every reading of bytes that are no text; a wide one from either byte. */
function wordsInBytes(bytes: Buffer): string {
  const wide = [bytes, bytes.subarray(1)].map((from) => from.subarray(0, from.length - (from.length % 2)));
  return [readableRuns(bytes.toString("utf-8")), ...wide.flatMap((from) => [readableWide(from.toString("utf16le")), readableWide(Buffer.from(from).swap16().toString("utf16le"))])].join("\n");
}

/** What a text would be refused for as a likely password or key. In the notes of a
 *  picture or video that much is only a guess, so the owner is asked instead. */
const looksLikeAKey = (text: string): boolean => scanForSecrets(text).matches.some((match) => sendVerdict(match) !== "pass");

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

function neverLeaves(ctx: ToolCallContext, sessionId: string, args: string, texts: readonly string[], unlike: readonly string[], typed: TypedWords): string | null {
  const text = [...texts, ...unlike].join("\n");
  if (checkCanariesInPayload(sessionId, text)) {
    recordCanaryExfilAudit(sessionId, ctx.tc.name);
    return "one of the hidden markers that reveal a leak";
  }
  if (referencedSecretNames(args).length > 0 || namesVaultEntry(withoutInternalArgs(ctx.args)) || TOOL_POLICIES[ctx.tc.name]?.signsInWithVault) return "a password or key saved in your vault";
  // Bytes that are no text hold random-looking runs of their own.
  if (looksLikeAKey(texts.join("\n"))
    || secretsWithEffect(unlike.join("\n"), "refuse:bytes").length > 0
    || fillsCredentialField(withoutInternalArgs(ctx.args))) return "what looks like a password or key";
  const carries = carriedWords([...texts, ...unlike], typed.passwords);
  if (carries) return "a password you typed in this chat";
  if (findPrivateContent(sessionId, text).length > 0 || findTaintInPayload(sessionId, text).length > 0) return "private text the agent read";
  return null;
}

/** `page`: the page a browser call acts on, null when there is none or it
 *  would not be read. */
export async function carriedPrivate(ctx: ToolCallContext, page: OpenPage | null, deps: PrivateGateDeps): Promise<Carried> {
  const sessionId = ctx.sessionId || "default", unread: string[] = [], contents: string[] = [], unlike: string[] = [];
  let media = 0;
  const { text, attachmentPaths } = egressPayload(ctx.tc.name, ctx.args, sessionId);
  const texts = [text];
  try { texts.push(await payloadOf(ctx, deps)); } catch (e) {
    if (!(e instanceof UnreadableClipboardError)) throw e;
    unread.push("what is on the clipboard");
  }
  if (attachmentPaths.length > 0 && checkAttachmentPaths(ctx.tc.name, attachmentPaths, sessionId)) return { refused: "a file that holds passwords or keys", unread, onlyMedia: false, doubt: "", contents };
  for (const path of attachmentPaths) {
    const inFile = await readFileCarried(ctx, path);
    contents.push(inFile?.digest ?? "");
    if (!inFile?.whole) unread.push(`the file ${quotedName(basename(path))}`);
    if (inFile?.media) media++;
    if (inFile?.readsAsText && personalDocumentPath(path, sessionId)) return { refused: "one of your own documents", unread, onlyMedia: false, doubt: "", contents };
    if (inFile) { (inFile.readsAsText ? texts : unlike).push(inFile.text); unlike.push(...inFile.words); }
  }
  if (ctx.tc.name === "browser" && PAGE_ACTING_ACTIONS.has(String(ctx.args.action ?? "").toLowerCase())) {
    if (page?.password) return { refused: "a password filled in on the page", unread, onlyMedia: false, doubt: "", contents };
    texts.push(...(page?.filled ?? []));
    if (!page || page.unread) unread.push("what is filled in on the page");
    if (page?.file) unread.push("a file already chosen on the page");
  }
  if (TOOL_POLICIES[ctx.tc.name]?.category === "computer") unread.push("what is in the window it acts on");
  const typed = passwordsTyped(ctx, sessionId);
  const refused = neverLeaves(ctx, sessionId, text, texts, unlike, typed);
  const doubt = !refused && carriedWords([...texts, ...unlike], typed.unsure) ? " It carries a word or code you typed in this chat that could be a password: check that it is not one." : "";
  return { refused, unread, onlyMedia: unread.length === media, doubt, contents };
}
