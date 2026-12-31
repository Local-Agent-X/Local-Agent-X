/**
 * show_card — the agent shows the user a card in the chat: one image, a title, a few
 * short facts and links. A product with its price and a link to the store, a recipe,
 * a place with directions, a person, a news story. On a voice call it is shown, not
 * spoken: the agent says "here are three" and the cards appear in the chat. The same
 * card draws in the desktop chat and on the phone, live and from history, because it
 * rides the tool result's `metadata.card` (persisted with the tool row like any
 * result metadata) and a call forwards it (server/voice-ws.ts).
 *
 * The picture is found by the tool, not the model (card-picture.ts): an image search,
 * then the linked page in a hidden browser tab, then a picture the model passed.
 *
 * The image is the one thing fetched off this computer, and it is shown as a copy
 * this app serves (shared/served-picture-copy.ts: the hardened egress path, raster
 * only, at most 5 MB, saved under the workspace's images/cards), so a client never
 * contacts the image's host. A card whose image cannot be fetched still shows,
 * without it.
 *
 * Nothing fetched reaches the model: the result is only that the card was shown.
 */
import { existsSync } from "node:fs";

import type { ToolDefinition, ToolResult } from "../types.js";
import type { canonicalFetch } from "./web-egress.js";
import { fileIsOfKind } from "./shared/media-kind.js";
import { keepWebPicture, servedImagesDir, webAddress } from "./shared/served-picture-copy.js";
import { confineToDir } from "../security/layer/index.js";
import { createLogger } from "../logger.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { overLimitRefusal, uncutText } from "./shared/uncut-text.js";
import { findCardPicture } from "./card-picture.js";
import { searchWebImages } from "./image-search-tool.js";
import { pagePicture } from "../browser/page-picture.js";

const logger = createLogger("tools.show-card");

/** A card as the clients draw it (metadata.card; agentxos chat.ts ChatCard). */
export interface ShowCard {
  title: string;
  subtitle?: string;
  /** A served path, /images/... */
  image?: string;
  facts?: Array<{ label: string; value: string }>;
  links?: Array<{ label: string; url: string }>;
  source?: string;
}

const MAX_FACTS = 4;
const MAX_LINKS = 3;

const TITLE_MAX = 200;
const LINE_MAX = 160;
const LABEL_MAX = 40;
const VALUE_MAX = 80;

/** The image as a served /images path: an existing one passes through, a web URL is
 *  fetched and saved. Throws with the reason a card goes without it. */
export async function cardImage(source: string, fetchImage?: typeof canonicalFetch): Promise<string> {
  if (source.startsWith("/images/")) {
    // The same confinement /images/ is served with (server/static-assets.ts).
    const file = confineToDir(servedImagesDir(), source.slice("/images/".length));
    if (file === null || !existsSync(file)) throw new Error(`no such image: ${source}`);
    if (!fileIsOfKind("image", file)) throw new Error(`not a picture: ${source}`);
    return source;
  }
  const url = webAddress(source);
  if (url === null) throw new Error("the image is not a web address or an /images path");
  return keepWebPicture(url, fetchImage);
}

/** The card the arguments describe, without its image; null when it has no title. */
export function cardOf(args: Record<string, unknown>): ShowCard | null {
  const title = uncutText(args.title);
  if (!title) return null;
  const card: ShowCard = { title };
  const subtitle = uncutText(args.subtitle);
  if (subtitle) card.subtitle = subtitle;
  const facts = (Array.isArray(args.facts) ? args.facts : []).flatMap((f) => {
    const o = (f ?? {}) as Record<string, unknown>;
    const label = uncutText(o.label);
    const value = uncutText(o.value);
    return label && value ? [{ label, value }] : [];
  }).slice(0, MAX_FACTS);
  if (facts.length > 0) card.facts = facts;
  const links = (Array.isArray(args.links) ? args.links : []).flatMap((l) => {
    const o = (l ?? {}) as Record<string, unknown>;
    const label = uncutText(o.label);
    const url = webAddress(o.url);
    return label && url ? [{ label, url }] : [];
  }).slice(0, MAX_LINKS);
  if (links.length > 0) card.links = links;
  const source = uncutText(args.source);
  if (source) card.source = source;
  return card;
}

/** The refusal for a card whose text does not fit it; null when it does. */
function cardTextRefusal(card: ShowCard): string | null {
  return overLimitRefusal([
    { name: "title", value: card.title, max: TITLE_MAX },
    { name: "subtitle", value: card.subtitle, max: LINE_MAX },
    ...(card.facts ?? []).flatMap((f, i) => [
      { name: `facts[${i}].label`, value: f.label, max: LABEL_MAX },
      { name: `facts[${i}].value`, value: f.value, max: VALUE_MAX },
    ]),
    ...(card.links ?? []).map((l, i) => ({ name: `links[${i}].label`, value: l.label, max: LABEL_MAX })),
    { name: "source", value: card.source, max: LINE_MAX },
  ]);
}

export const showCardTool: ToolDefinition = {
  name: "show_card",
  compactDescription: "Show the user a card in the chat: one image, title, up to 4 short facts, up to 3 links. On a voice call it is shown, not spoken. One card per item.",
  description:
    "Show the user a card in the chat: one image, a title, an optional subtitle, up to 4 short facts (price, rating, time, " +
    "distance) and up to 3 links (store page, recipe, directions, article), with the source site. Use it whenever a picture " +
    "or a link helps more than words: products to compare, a recipe, a place, a person, a news story, a result you found. " +
    "One card per item; call it once for each of a few options. On a voice call the card is SHOWN, not spoken: say briefly " +
    "what you are showing ('here are three gliders') and don't read the card's details aloud. Give the card its link: " +
    "the card finds its own picture from it (an image search, then the linked page), so don't look for pictures " +
    "yourself. `image` is only for a card with no link: a web address or an /images path you made. Links only open " +
    "pages: showing a store link never buys anything.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: `What the card is about (a product name, a recipe, a place). At most ${TITLE_MAX} characters.` },
      subtitle: { type: "string", description: `One short line under the title, at most ${LINE_MAX} characters.` },
      image: { type: "string", description: "Only for a card with no link: its https address, or an /images/... path. A card with a link finds its own picture." },
      facts: {
        type: "array",
        description: `Up to 4 short label/value pairs, e.g. {label:'Price', value:'$189'}. Label at most ${LABEL_MAX} characters, value ${VALUE_MAX}.`,
        items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] },
      },
      links: {
        type: "array",
        description: `Up to 3 links, e.g. {label:'View on Amazon', url:'https://...'}. Label at most ${LABEL_MAX} characters.`,
        items: { type: "object", properties: { label: { type: "string" }, url: { type: "string" } }, required: ["label", "url"] },
      },
      source: { type: "string", description: "The site the card's details came from, e.g. 'amazon.com'." },
    },
    required: ["title"],
  },
  async execute(args): Promise<ToolResult> {
    const card = cardOf(args);
    if (card === null) return { content: "show_card needs a title.", isError: true };
    const tooLong = cardTextRefusal(card);
    if (tooLong) return { content: tooLong, isError: true };
    const modelImage = typeof args.image === "string" && args.image.trim() ? args.image.trim() : undefined;
    const picture = await findCardPicture(card, modelImage, sessionIdOf(args) ?? "default", {
      search: searchWebImages,
      page: pagePicture,
      save: (source) => cardImage(source),
    });
    let note = "";
    if (picture) card.image = picture;
    else {
      note = " (without a picture: none could be found)";
      logger.info(`[show_card] "${card.title}" shown without a picture`);
    }
    return { content: `Shown to the user as a card: "${card.title}"${note}.`, metadata: { card } };
  },
};
