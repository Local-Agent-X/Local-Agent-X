/**
 * Where the images are in a request, for each of the two message shapes the
 * adapters send. Claude (API and subscription), Codex and Gemini send the
 * shared TransportMessage, whose `images` each transport turns into its own
 * wire parts at send time (images-to-openai-parts.ts); the OpenAI-compatible
 * family (Grok, GPT, Cerebras, local runtimes, Ollama, a custom endpoint)
 * sends Chat Completions messages whose `image_url` parts are already built.
 *
 * An image is known by a key that is the same in every request that carries
 * it (its content, or the file it is read from), so a change made to it once
 * is made again on every later request of the same adapter.
 */
import { createHash } from "node:crypto";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { TransportMessage } from "../anthropic/types.js";

/** One image a request carries. */
export interface WireImage {
  key: string;
  /** Its file name, when the request has one, for the note to the model. */
  name?: string;
  dataUrl?: string;
  filePath?: string;
}

/** What is sent in an image's place: the image re-encoded, or a note. */
export type ImageEdit = { kind: "replace"; dataUrl: string } | { kind: "remove"; note: string };

export interface ImageLocator<M> {
  /** Every image in the messages, oldest first, once per place it appears. */
  images(messages: readonly M[]): WireImage[];
  /** The messages with each edited image re-encoded or replaced by its note. */
  apply(messages: readonly M[], edits: ReadonlyMap<string, ImageEdit>): M[];
}

const contentKey = (url: string): string => `sha256:${createHash("sha256").update(url).digest("hex")}`;

type TransportImage = NonNullable<TransportMessage["images"]>[number];

function transportKey(img: TransportImage): string {
  return img.url.startsWith("data:") ? contentKey(img.url) : `file:${img.filePath ?? img.url}`;
}

export const TRANSPORT_IMAGES: ImageLocator<TransportMessage> = {
  // A ref with neither inline bytes nor a file is sent as a note, never as an
  // image (images-to-openai-parts.ts), so it is not one here.
  images: (messages) => messages.flatMap((m) => (m.images ?? []).flatMap((img): WireImage[] => {
    if (img.url.startsWith("data:")) return [{ key: transportKey(img), name: img.name, dataUrl: img.url }];
    return img.filePath ? [{ key: transportKey(img), name: img.name, filePath: img.filePath }] : [];
  })),
  apply: (messages, edits) => messages.map((m) => {
    if (!m.images?.length) return m;
    const notes: string[] = [];
    let changed = false;
    const images = m.images.flatMap((img) => {
      const edit = edits.get(transportKey(img));
      if (!edit) return [img];
      changed = true;
      if (edit.kind === "remove") { notes.push(edit.note); return []; }
      return [{ ...img, url: edit.dataUrl }];
    });
    if (!changed) return m;
    const row: TransportMessage = { ...m, content: [m.content, ...notes].filter((t) => t.trim().length > 0).join("\n\n") };
    if (images.length > 0) row.images = images;
    else delete row.images;
    return row;
  }),
};

type ChatPart = { type: string; text?: string; image_url?: { url: string; detail?: string } };

export const CHAT_IMAGES: ImageLocator<ChatCompletionMessageParam> = {
  images: (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content as ChatPart[] : [])
    .flatMap((p): WireImage[] => (p.type === "image_url" && p.image_url
      ? [{ key: contentKey(p.image_url.url), ...(p.image_url.url.startsWith("data:") ? { dataUrl: p.image_url.url } : {}) }]
      : []))),
  apply: (messages, edits) => messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const notes: ChatPart[] = [];
    let changed = false;
    const parts = (m.content as ChatPart[]).flatMap((p) => {
      const edit = p.type === "image_url" && p.image_url ? edits.get(contentKey(p.image_url.url)) : undefined;
      if (!edit || !p.image_url) return [p];
      changed = true;
      if (edit.kind === "remove") { notes.push({ type: "text", text: edit.note }); return []; }
      return [{ ...p, image_url: { ...p.image_url, url: edit.dataUrl } }];
    });
    return changed ? { ...m, content: [...parts, ...notes] } as ChatCompletionMessageParam : m;
  }),
};
