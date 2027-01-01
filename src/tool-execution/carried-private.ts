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
 * and nothing says so. Nor are words in quoted-printable that spells each letter as
 * its code (=59=6F=75). Base64 and hex are read wherever they begin, over lines too.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { OpenPage } from "../browser/filled-fields.js";
import { findPrivateContent, privateReadsState } from "../data-lineage/private-content.js";
import { findTaintInPayload } from "../data-lineage/index.js";
import { taintState } from "../data-lineage/taint.js";
import { referencedSecretNames } from "../secret-destination-gate.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { decodedFromAnyStart, knownSecretValues, namesCredential, scanForSecrets, secretsWithEffect, sendVerdict } from "../security/secrets/index.js";
import { mostMbTaken, TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { checkCanariesInPayload, getSessionCanaries, recordCanaryExfilAudit } from "../threat/canaries.js";
import { bytesAreMedia } from "../tools/shared/media-kind.js";
import { PAGE_ACTING_ACTIONS } from "../tools/browser-tools/action-tables.js";
import { checkAttachmentPaths } from "../tools/http-egress-guard.js";
import { readableIn } from "./byte-search.js";
import { holdsMedia, MOST_SEARCHED, openPlainFile, readByFormat, searchPlainFile, sizeOf, TOO_LARGE, UNPACK_TIME, UNSEARCHED } from "./carried-file.js";
import type { ToolCallContext } from "./context.js";
import { quotedName } from "./card-words.js";
import { egressPayload } from "./egress-payload.js";
import { isInternalArgKey, withoutInternalArgs } from "./internal-args.js";
import { UnreadableClipboardError } from "./private-content-computer.js";
import { payloadOf, type PrivateGateDeps } from "./private-content-destinations.js";
import { personalDocumentPath } from "./private-read-record.js";
import { carriedWords, passwordsTyped, type TypedWords } from "./typed-passwords.js";

/** What searching the words of a call's files, and what stands in base64 and hex in
 *  what they unpack to, may take, all of it together. Past that the search of their
 *  bytes stands, and none of them counts as read. */
export const FORMATS_TIME = { ms: 4_000 };
const MB = 1024 * 1024;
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

/** What a text would be refused for as a likely password or key. In the notes of a
 *  picture or video that much is only a guess, so the owner is asked instead. */
const looksLikeAKey = (text: string, inMedia = false): boolean => scanForSecrets(text, inMedia).matches.some((match) => sendVerdict(match) !== "pass");

/** Letters that base64 and hex in one text may come to, layer in layer, for each
 *  letter of it: more than any does that was not made to be searched for long. */
const MOST_INSIDE = 32;
/** Between what two runs decode to. A line's end alone would make one run of them, and
 *  a row of one letter would decode to itself for ever. */
const APART = "\n.\n";
/** Letters that all base64 and hex of a call may come to: that of some 3 MB of text
 *  written in base64 (a picture in base64 comes to hardly any). Past that no more is
 *  decoded: all was searched as it stands, and what it was in counts as not read, so
 *  the owner is asked, and told why. */
export const MOST_DECODED = { letters: 4 * MB };
const TOO_MUCH_INSIDE = " (it holds more in base64 or hex than the check decodes)";

/** Looks through one text after another for what never leaves. */
class Search {
  /** Did one hold a word or code that could be a password? */
  doubt = false;
  /** Is what is looked through the bytes of a picture or video? */
  inMedia = false;
  /** Was something left that was not decoded? */
  undecoded = false;
  private decoded = 0;
  private readonly sessionId: string;
  private readonly typed: TypedWords;
  constructor(private readonly ctx: ToolCallContext) { this.sessionId = ctx.sessionId || "default"; this.typed = passwordsTyped(ctx, this.sessionId); }

  /** Changes whenever what is looked for does. */
  state(): string {
    const { sessionId, typed } = this;
    return createHash("sha256").update(JSON.stringify([getSessionCanaries(sessionId), typed, knownSecretValues(), privateReadsState(sessionId), taintState(sessionId)])).digest("hex");
  }

  /** `unlike`: readings of bytes that are no text. `args`: the arguments as one text,
   *  the first time, when what they name is looked at too. */
  find(texts: readonly string[], unlike: readonly string[], args?: string): string | null {
    return this.look(texts, unlike, args) ?? this.inside([...texts, ...unlike].join("\n"));
  }

  /** What stands in a text in base64 or hex, searched as the bytes it is, and what
   *  stands in that. Bytes that start as a picture are searched as a picture's. */
  inside(of: string): string | null {
    let text = of;
    for (let room = MOST_INSIDE * (text.length + 1024); ;) {
      if (this.decoded > MOST_DECODED.letters) { this.undecoded = true; return null; }
      const media: string[] = [], other: string[] = [];
      for (const bytes of decodedFromAnyStart(text)) { const one = readableIn(bytes); if (one !== "") (this.inMedia || bytesAreMedia(bytes) ? media : other).push(one); }
      text = [...media, ...other].join(APART);
      if (text === "") return null;
      room -= text.length;
      this.decoded += text.length;
      if (room < 0) throw new Error("more letters in letters than are read");
      const found = (other.length > 0 ? this.look([], [other.join(APART)], undefined, false) : null) ?? (media.length > 0 ? this.look([], [media.join(APART)], undefined, true) : null);
      if (found !== null) return found;
    }
  }

  /** What stands in them as they are. */
  look(texts: readonly string[], unlike: readonly string[], args?: string, inMedia = this.inMedia): string | null {
    const { ctx, sessionId } = this, text = [...texts, ...unlike].join("\n");
    if (checkCanariesInPayload(sessionId, text)) {
      recordCanaryExfilAudit(sessionId, ctx.tc.name);
      return "one of the hidden markers that reveal a leak";
    }
    if (args !== undefined && (referencedSecretNames(args).length > 0 || namesVaultEntry(withoutInternalArgs(ctx.args)) || TOOL_POLICIES[ctx.tc.name]?.signsInWithVault)) return "a password or key saved in your vault";
    // Bytes that are no text hold random-looking runs of their own.
    if (looksLikeAKey(texts.join("\n"), inMedia)
      || secretsWithEffect(unlike.join("\n"), "refuse:bytes", inMedia).length > 0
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

/** What one file of a call says. */
interface InFile { digest: string; refused: string | null; readsAsText: boolean; whole: boolean; media: boolean; doubt: boolean; undecoded: boolean }
/** A call is judged up to three times. Its file is read each time, and searched once
 *  for each content it has had and each thing it was searched for. */
const judgedFiles = new WeakMap<ToolCallContext, Map<string, InFile>>();

/** `left`: the time this call still has for reading formats. */
async function judgeFile(ctx: ToolCallContext, path: string, size: number, search: Search, left: { ms: number }): Promise<InFile | null> {
  const file = await openPlainFile(path, size);
  if (!file) return null;
  const known = judgedFiles.get(ctx) ?? new Map<string, InFile>(), key = `${file.digest} ${search.state()} ${path}`, before = known.get(key);
  judgedFiles.set(ctx, known);
  if (before) return before;
  const { digest, readsAsText, whole } = file, inside = (text: string): string | null => search.inside(text);
  const look = (text: string, asText: boolean): string | null => (asText ? search.look([text], []) : search.look([], [text]));
  search.doubt = search.undecoded = false;
  search.inMedia = holdsMedia(path, file);
  let refused = await searchPlainFile(path, file, look), media = false;
  if (refused === null) {
    // All bytes as they stand, before any time goes into what stands in them encoded.
    const read = await readByFormat(path, file, performance.now() + UNPACK_TIME.ms, look);
    refused = read.found ?? (read.ended ? null : UNSEARCHED);
    if (refused === null) {
      refused = await searchPlainFile(path, file, inside);
      // Only what it stands for was not looked at to the end.
      if (refused === UNSEARCHED) { refused = null; search.undecoded = true; }
      const from = performance.now(), until = from + left.ms, words = refused === null ? search.inWords(read.words, until) : { found: refused, late: false };
      refused = words.found;
      const again = refused === null && !words.late ? await readByFormat(path, file, until, inside) : null;
      refused ??= again?.found ?? null;
      media = read.genuine && again?.genuine === true && performance.now() <= until && !search.undecoded && !looksLikeAKey(read.notes, true);
      left.ms -= performance.now() - from;
    }
  }
  const inFile = { digest, refused, readsAsText, whole: whole && !search.undecoded, media, doubt: search.doubt, undecoded: search.undecoded };
  known.set(key, inFile);
  return inFile;
}

/** `page`: the page a browser call acts on, null when there is none or it
 *  would not be read. */
export async function carriedPrivate(ctx: ToolCallContext, page: OpenPage | null, deps: PrivateGateDeps): Promise<Carried> {
  const sessionId = ctx.sessionId || "default", unread: string[] = [], contents: string[] = [];
  const refusedFor = (refused: string): Carried => ({ refused, unread, onlyMedia: false, doubt: "", contents });
  let media = 0;
  const { text, attachmentPaths } = egressPayload(ctx.tc.name, ctx.args, sessionId);
  const texts = [text];
  try { texts.push(await payloadOf(ctx, deps)); } catch (e) {
    unread.push(e instanceof UnreadableClipboardError ? "what is on the clipboard" : "all that it would send");
  }
  const sizes = attachmentPaths.map(sizeOf);
  if (sizes.some((size) => (size ?? 0) > MOST_SEARCHED)) return refusedFor(TOO_LARGE);
  // One the tool itself won't take is not searched, nor is anybody asked about it.
  const most = mostMbTaken(ctx.tc.name);
  if (sizes.some((size) => (size ?? 0) > most * MB)) return refusedFor(`a file larger than the ${most} MB it takes`);
  if (attachmentPaths.length > 0 && checkAttachmentPaths(ctx.tc.name, attachmentPaths, sessionId)) return refusedFor("a file that holds passwords or keys");
  if (ctx.tc.name === "browser" && PAGE_ACTING_ACTIONS.has(String(ctx.args.action ?? "").toLowerCase())) {
    if (page?.password) return refusedFor("a password filled in on the page");
    texts.push(...(page?.filled ?? []));
    if (!page || page.unread) unread.push("what is filled in on the page");
    if (page?.file) unread.push("a file already chosen on the page");
  }
  if (TOOL_POLICIES[ctx.tc.name]?.category === "computer") unread.push("what is in the window it acts on");
  const search = new Search(ctx);
  let refused: string | null;
  try { refused = search.find(texts, [], text); } catch { refused = "text that could not be searched to its end for passwords, keys and private text"; }
  if (refused) return refusedFor(refused);
  let unsure = search.doubt;
  if (search.undecoded && !unread.includes("all that it would send")) unread.push(`all that it would send${TOO_MUCH_INSIDE}`);
  const left = { ...FORMATS_TIME };
  for (const [i, path] of attachmentPaths.entries()) {
    const size = sizes[i], inFile = size === null ? null : await judgeFile(ctx, path, size, search, left);
    contents.push(inFile?.digest ?? "");
    if (inFile?.refused) return refusedFor(inFile.refused);
    if (inFile?.readsAsText && personalDocumentPath(path, sessionId)) return refusedFor("one of your own documents");
    if (!inFile?.whole) unread.push(`the file ${quotedName(basename(path))}${inFile?.undecoded ? TOO_MUCH_INSIDE : ""}`);
    if (inFile?.media) media++;
    unsure ||= inFile?.doubt === true;
  }
  const doubt = unsure ? " It carries a word or code you typed in this chat that could be a password: check that it is not one." : "";
  return { refused: null, unread, onlyMedia: unread.length === media, doubt, contents };
}
