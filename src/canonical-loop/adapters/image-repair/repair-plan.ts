/**
 * What to change in a request a provider refused because of its images, by
 * the refusal's category (resilience-policy.ts classifyProviderError):
 *
 *   imageTooLarge      each image over the wire's documented limits is made
 *                      smaller to fit them; if none is over, each is sent at
 *                      half its side. One that will not fit is removed.
 *   imageCorrupt       an image that does not decode is removed; one in a type
 *                      the wire does not read, or labelled as another type, is
 *                      converted. If every image decodes and is in order, the
 *                      provider did not say which one it could not read, and
 *                      all of them are removed so the request goes.
 *   imageCount         the oldest are removed, down to the number the refusal
 *                      names, else the wire's documented maximum, else half.
 *   imagesUnsupported  every image is removed.
 *
 * An image already changed on an earlier request that is refused again is
 * removed. A removed image is replaced by a short note to the model saying so
 * and why; the summary is what the user is told.
 */
import type { ProviderErrorVerdict } from "../../../resilience-policy.js";
import { base64Length, decodedImage, fitImage, imageHeader, loadImage, type FitTarget } from "./encode.js";
import { perImageLimits, type WireImageLimits } from "./limits.js";
import type { ImageEdit, WireImage } from "./locators.js";

type ImageCategory = "imageTooLarge" | "imageCorrupt" | "imageCount" | "imagesUnsupported";

export interface ImageRepairPlan {
  edits: Map<string, ImageEdit>;
  /** One sentence for the chat: what was refused and what was changed. */
  summary: string;
}

const CAUSE: Record<ImageCategory, string> = {
  imageTooLarge: "The model's provider refused an image as too large",
  imageCorrupt: "The model's provider could not read an image",
  imageCount: "The model's provider refused the request for carrying too many images",
  imagesUnsupported: "This model does not take images",
};

const isImageCategory = (c: string): c is ImageCategory => c in CAUSE;

/** Longest file name the note to the model quotes. */
const MAX_NOTE_NAME = 80;

/** An image's file name as the note quotes it: on one line, with no quote or
 *  bracket that could end the note early, and short. */
function noteName(name: string): string {
  const flat = name.replace(/[\x00-\x1f\x7f"“”[\]]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > MAX_NOTE_NAME ? `${flat.slice(0, MAX_NOTE_NAME - 1)}…` : flat;
}

/** The edits for one request, counted for the summary. */
class Changes {
  readonly edits = new Map<string, ImageEdit>();
  resized = 0;
  converted = 0;
  removed = 0;

  replace(img: WireImage, dataUrl: string, how: "resized" | "converted"): void {
    this.edits.set(img.key, { kind: "replace", dataUrl });
    this[how]++;
  }

  remove(img: WireImage, why: string): void {
    if (this.edits.get(img.key)?.kind === "remove") return;
    const name = img.name ? noteName(img.name) : "";
    const label = name ? `Image "${name}"` : "An image";
    this.edits.set(img.key, { kind: "remove", note: `[${label} was removed by Local Agent X before sending: ${why}.]` });
    this.removed++;
  }
}

const unique = (images: readonly WireImage[]): WireImage[] =>
  [...new Map(images.map((img) => [img.key, img] as const)).values()];

/** The changes a refused request needs, or null when nothing in it can help. */
export async function planImageRepair(
  images: readonly WireImage[],
  prior: ReadonlyMap<string, ImageEdit>,
  verdict: ProviderErrorVerdict,
  message: string,
  limits: WireImageLimits,
): Promise<ImageRepairPlan | null> {
  const category = verdict.category;
  if (!isImageCategory(category)) return null;
  const onWire = images.filter((img) => prior.get(img.key)?.kind !== "remove");
  if (onWire.length === 0) return null;
  const changes = new Changes();
  const target: FitTarget = { ...perImageLimits(limits, onWire.length), formats: limits.formats };
  if (category === "imagesUnsupported") for (const img of unique(onWire)) changes.remove(img, "this model does not take images");
  else if (category === "imageCount") keepNewest(onWire, keepCount(message, limits, onWire.length), changes);
  else if (category === "imageTooLarge") await shrink(unique(onWire), prior, target, changes);
  else await convertUnreadable(unique(onWire), prior, target, changes);
  if (changes.edits.size === 0) return null;
  return { edits: changes.edits, summary: summaryOf(category, changes) };
}

/** How many images to keep: the number the refusal names, else the wire's
 *  documented maximum, else half; never as many as were sent. */
function keepCount(message: string, limits: WireImageLimits, sent: number): number {
  const said = /\b(?:max(?:imum)?(?:\s+(?:is|of))?|at most|up to|exceeds?|limit(?:\s+(?:is|of))?)\s*:?\s*(\d{1,5})\b/i.exec(message);
  const named = said ? Number(said[1]) : undefined;
  const keep = Math.min(named ?? Infinity, limits.maxCount ?? Infinity);
  return Number.isFinite(keep) && keep < sent ? keep : Math.floor(sent / 2);
}

function keepNewest(onWire: readonly WireImage[], keep: number, changes: Changes): void {
  const uses = new Map<string, number>();
  for (const img of onWire) uses.set(img.key, (uses.get(img.key) ?? 0) + 1);
  let left = onWire.length;
  for (const img of onWire) {
    if (left <= keep) break;
    if (changes.edits.has(img.key)) continue;
    changes.remove(img, `the model takes at most ${keep} images in one request, so the oldest were left out`);
    left -= uses.get(img.key) ?? 1;
  }
}

async function shrink(images: WireImage[], prior: ReadonlyMap<string, ImageEdit>, target: FitTarget, changes: Changes): Promise<void> {
  const fits: Array<{ img: WireImage; bytes: Buffer; edge: number }> = [];
  for (const img of images) {
    if (prior.get(img.key)?.kind === "replace") { changes.remove(img, "the model refused it as too large even after it was made smaller"); continue; }
    const loaded = await loadImage(img);
    if (!loaded) continue;
    const facts = await imageHeader(loaded.bytes);
    if (!facts) { changes.remove(img, "the model could not read it"); continue; }
    const edge = Math.max(facts.width, facts.height);
    const over = (target.maxBytes !== undefined && base64Length(loaded.bytes.length) > target.maxBytes)
      || (target.maxEdge !== undefined && edge > target.maxEdge);
    if (over) await refit(img, loaded.bytes, target, undefined, changes);
    else fits.push({ img, bytes: loaded.bytes, edge });
  }
  // Nothing was over a documented limit: the provider counts differently, or
  // documents none. Halve each side, which the refusal's "too large" allows.
  if (changes.edits.size > 0) return;
  for (const { img, bytes, edge } of fits) await refit(img, bytes, target, Math.max(256, Math.floor(edge / 2)), changes);
}

async function refit(img: WireImage, bytes: Buffer, target: FitTarget, startEdge: number | undefined, changes: Changes): Promise<void> {
  const fitted = await fitImage(bytes, target, startEdge);
  if (fitted) changes.replace(img, fitted.dataUrl, "resized");
  else changes.remove(img, "it could not be made small enough for the model");
}

async function convertUnreadable(images: WireImage[], prior: ReadonlyMap<string, ImageEdit>, target: FitTarget, changes: Changes): Promise<void> {
  const readable: WireImage[] = [];
  for (const img of images) {
    if (prior.get(img.key)?.kind === "replace") { changes.remove(img, "the model could not read it, even re-encoded"); continue; }
    const loaded = await loadImage(img);
    if (!loaded) continue;
    const facts = await decodedImage(loaded.bytes);
    if (!facts) { changes.remove(img, "the model could not read it, and it does not decode as an image"); continue; }
    const mislabelled = loaded.labelled !== undefined && loaded.labelled !== facts.mime;
    if (!target.formats.includes(facts.mime) || mislabelled) {
      const fitted = await fitImage(loaded.bytes, target);
      if (fitted) changes.replace(img, fitted.dataUrl, "converted");
      else changes.remove(img, "the model could not read it");
      continue;
    }
    readable.push(img);
  }
  if (changes.edits.size > 0) return;
  for (const img of readable) changes.remove(img, "the model could not read an image in this request and did not say which");
}

function summaryOf(category: ImageCategory, c: Changes): string {
  const n = (k: number) => (k === 1 ? "1 image" : `${k} images`);
  const done = [
    ...(c.resized ? [`made ${n(c.resized)} smaller`] : []),
    ...(c.converted ? [`converted ${n(c.converted)} to a type it reads`] : []),
    ...(c.removed ? [`removed ${n(c.removed)} and told the model why`] : []),
  ];
  const list = done.length > 1 ? `${done.slice(0, -1).join(", ")} and ${done[done.length - 1]}` : done[0];
  return `${CAUSE[category]}, so Local Agent X ${list}, then sent the request again.`;
}
