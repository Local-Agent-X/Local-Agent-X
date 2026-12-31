import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition, ToolResult } from "../../types.js";
import { sessionIdOf } from "../../workspace/paths.js";
import { pickedFileOf } from "../../tool-execution/internal-args.js";
import { FormData } from "undici";
import { canonicalFetch } from "../web-egress.js";
import { imageMimeOf, okWithImage, resolveMediaProvider, mediaProviderLabel, withMediaNote, findRecentLocalImage, workspaceDir, PROMPT_REFS_EARLIER_IMAGE, mediaCallFailed } from "./shared.js";
import { resolveLocalImagePath } from "../shared/media-path.js";
import { ok, err } from "../result-helpers.js";
import { requestCodexImage } from "./codex-images.js";
import { noFreeMediaMessage, paidMediaApisAllowed, PAID_MEDIA_SETTING_LABEL } from "./paid-media.js";
import { CODEX_IMAGE_MODEL } from "../../codex-client/images.js";
import { readErrorBody } from "../../provider-error.js";
import { measured, promptWithShape, sizeArg, sizeLine, xaiAspectOf, type Shape } from "./picture-size.js";
import { onSolidBackground, type OnSolid } from "./solid-background.js";

interface LoadedImage { buf: Buffer; mime: string; source: string; }

/** The picture to edit as an engine is given it. */
interface EditSource extends LoadedImage { shape?: Shape; background?: OnSolid["background"] }

/** What the result says about the source: where it came from, and that its see-through parts were filled. */
const sourceLine = (image: EditSource): string =>
  `Source: ${image.source}${image.background ? ` (its transparent parts were filled with ${image.background} for the edit: image engines cannot read transparency, so the result has none)` : ""}`;

const EXT_FOR_MIME: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** Resolve an image reference (data URL, local path/URL, or remote http URL)
 *  into bytes + mime. Returns null if it can't be loaded. */
async function loadImage(ref: string, sessionId: string | undefined): Promise<LoadedImage | null> {
  const s = (ref || "").trim();
  if (!s) return null;

  const data = s.match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
  if (data) {
    return { buf: Buffer.from(data[2], "base64"), mime: data[1].toLowerCase(), source: "inline data URL" };
  }

  const local = resolveLocalImagePath(s, sessionId);
  if (local) {
    const buf = readFileSync(local);
    return { buf, mime: imageMimeOf(buf, local), source: local };
  }

  if (/^https?:\/\//i.test(s)) {
    // A model-named host: the SSRF-pinned, egress-gated fetch, like every
    // other off-box read a tool makes from a URL the model chose.
    const res = await canonicalFetch(s, { timeoutMs: 30_000 });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    return { buf, mime: imageMimeOf(buf, s, ct), source: s };
  }

  return null;
}

/** Persist edited bytes into the canonical workspace images/ dir and return a
 *  result that rides the bytes so chat + the messaging bridges forward it. */
async function saveEdited(buffer: Buffer, lines: string[], prompt: string, image: EditSource, asked: Shape | undefined): Promise<ToolResult> {
  const imagesDir = workspaceDir("images");
  if (!existsSync(imagesDir)) mkdirSync(imagesDir, { recursive: true });
  const filename = `edit_${Date.now()}.png`;
  const savePath = join(imagesDir, filename);
  writeFileSync(savePath, buffer);
  return okWithImage(
    [...lines, await sizeLine(buffer, { asked, source: image.shape }), `Saved: ${savePath}`, `View: /images/${filename}`].join("\n"),
    { b64: buffer.toString("base64"), path: savePath, question: `Edited image: ${prompt}` },
  );
}

/** Edit via OpenAI gpt-image-1 — multipart upload of image (+ optional mask).
 *  A mask's transparent pixels mark the region to regenerate; everything else
 *  is preserved. With no mask the whole image is re-rendered from the prompt. */
async function editViaOpenai(
  prompt: string,
  apiKey: string,
  image: EditSource,
  mask: LoadedImage | null,
  size: Shape | undefined,
): Promise<ToolResult> {
  // undici's own FormData: canonicalFetch is undici's fetch, which recognizes
  // only its own class as multipart (Node's global FormData would be sent as a
  // string).
  const form = new FormData();
  form.append("model", "gpt-image-1");
  form.append("prompt", prompt);
  form.append("image", new Blob([image.buf], { type: image.mime }), `image.${EXT_FOR_MIME[image.mime] || "png"}`);
  if (mask) form.append("mask", new Blob([mask.buf], { type: "image/png" }), "mask.png");
  if (size) form.append("size", size.label);

  const res = await canonicalFetch("https://api.openai.com/v1/images/edits", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` }, // FormData sets the multipart Content-Type + boundary
    body: form,
    timeoutMs: 180_000,
  });
  if (!res.ok) {
    const { text: errText } = await readErrorBody(res);
    return err(`OpenAI image edit failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const body = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
  const first = body.data?.[0];
  let buffer: Buffer;
  if (first?.b64_json) {
    buffer = Buffer.from(first.b64_json, "base64");
  } else if (first?.url) {
    // The provider names the download host; canonicalFetch pins and allowlists it.
    const imgRes = await canonicalFetch(first.url, { timeoutMs: 30_000 });
    if (!imgRes.ok) return err("OpenAI returned an image URL that could not be fetched.");
    buffer = Buffer.from(await imgRes.arrayBuffer());
  } else {
    return err("OpenAI returned no edited image.");
  }

  return saveEdited(buffer, [
    `Image edited via OpenAI gpt-image-1!`,
    `Prompt: ${prompt}`,
    sourceLine(image),
    mask ? `Mask: ${mask.source} (only the masked region was regenerated)` : `No mask — whole image re-rendered from the prompt.`,
  ], prompt, image, size);
}

/** Edit via xAI Grok Imagine — POST /v1/images/edits with the source image as
 *  a base64 data URI (xAI can't reach 127.0.0.1 loopback URLs). Prompt-driven;
 *  xAI editing has no mask support, so the change is described in the prompt. */
async function editViaXai(
  prompt: string,
  apiKey: string,
  image: EditSource,
  quality: boolean,
  size: Shape | undefined,
): Promise<ToolResult> {
  const res = await canonicalFetch("https://api.x.ai/v1/images/edits", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: quality ? "grok-imagine-image-quality" : "grok-imagine-image",
      prompt,
      image: { url: `data:${image.mime};base64,${image.buf.toString("base64")}`, type: "image_url" },
      ...(size ? { aspect_ratio: xaiAspectOf(size) } : {}),
    }),
    timeoutMs: 120_000,
  });
  if (!res.ok) {
    const { text: errText } = await readErrorBody(res);
    return err(`xAI image edit failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const body = (await res.json()) as { data?: Array<{ url?: string; b64_json?: string }> };
  const first = body.data?.[0];
  if (!first?.url && !first?.b64_json) return err("xAI returned no edited image.");
  let buffer: Buffer;
  if (first.b64_json) {
    buffer = Buffer.from(first.b64_json, "base64");
  } else {
    const imgRes = await canonicalFetch(first.url!, { timeoutMs: 30_000 });
    if (!imgRes.ok) return ok(`Image edited via Grok Imagine!\nPrompt: ${prompt}\nView: ${first.url}\n(Could not save locally)`);
    buffer = Buffer.from(await imgRes.arrayBuffer());
  }

  return saveEdited(buffer, [
    `Image edited via Grok Imagine (${quality ? "quality" : "fast"})!`,
    `Prompt: ${prompt}`,
    sourceLine(image),
    `Prompt-driven edit (xAI has no mask support — describe precise changes in the prompt).`,
  ], prompt, image, size);
}

/** Edit via the ChatGPT subscription — the source rides as a data URL in the
 *  JSON body. Prompt-driven: the route takes no mask. */
async function editViaCodex(prompt: string, token: string, image: EditSource, size: Shape | undefined): Promise<ToolResult> {
  const out = await requestCodexImage(token, promptWithShape(prompt, size), [`data:${image.mime};base64,${image.buf.toString("base64")}`]);
  if ("result" in out) return out.result;
  return saveEdited(out.buffer, [
    `Image edited via ChatGPT (${CODEX_IMAGE_MODEL})!`,
    `Prompt: ${prompt}`,
    sourceLine(image),
    `Prompt-driven edit (the ChatGPT route takes no mask — describe precise changes in the prompt).`,
  ], prompt, image, size);
}

/** The picture to edit when the call leaves it out, or names one that is not
 *  there while the prompt points at an earlier one: the most recent local
 *  image. An address is taken at its word; one that does not load is an error. */
function pictureLeftOut(args: Record<string, unknown>, sessionId: string | undefined): { arg: string; path: string } | null {
  const named = typeof args.image === "string" ? args.image.trim() : "";
  if (named && (/^(https?:|data:)/i.test(named) || resolveLocalImagePath(named, sessionId) || !PROMPT_REFS_EARLIER_IMAGE.test(String(args.prompt || "")))) return null;
  const path = findRecentLocalImage();
  return path ? { arg: "image", path } : null;
}

export const editImageTool: ToolDefinition = {
  name: "edit_image",
  picksFile: pictureLeftOut,
  compactDescription: "Edit an EXISTING image (recolor, change, add or remove part) keeping the rest. Use this, not generate_image, for a user's photo. A `mask` needs an OpenAI API key; paid keys only if the user allows them.",
  description:
    "Edit an EXISTING image instead of generating a new one — recolor, change, add, or remove part of a " +
    "photo while keeping the rest. Use this (not generate_image) when the user gives you a photo to " +
    "modify: generate_image can't see the source pixels. Defaults to the engine of the model the user chats on (a Grok chat edits on xAI Grok Imagine; a " +
    "ChatGPT or OpenAI chat on the ChatGPT subscription, gpt-image-2, when signed in, else OpenAI), and any other " +
    "chat to the default engine from Settings → Media (Grok or ChatGPT), or the other one when that isn't connected; " +
    "Grok and ChatGPT edits are prompt-driven, no mask. Routes to OpenAI " +
    "gpt-image-1 when a `mask` is supplied or OpenAI is forced — only OpenAI does pixel-locked masked edits " +
    "(transparent mask pixels = regenerate, opaque = preserve exactly). For a precise 'change ONLY X' edit, " +
    "supplying a mask + OpenAI gives the cleanest result. " +
    "A paid API key (OpenAI, or xAI without the SuperGrok sign-in), masked edits included, is used only when the user has turned on " +
    "'Allow paid API keys for images and video' in Settings → Media; otherwise it is refused — tell the user, do not retry another way.",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Describe the change. Be specific about what to keep unchanged (e.g. 'change only the dial to deep green; keep the case, bezel, hands, bracelet, angle, lighting and background identical').",
      },
      image: {
        type: "string",
        description: "The source image to edit: an /images/… or /uploads/… URL, a local file path, an http(s) URL, or a data: URL. Omit only if the user just attached/generated one and the prompt refers to it.",
      },
      mask: {
        type: "string",
        description: "Optional PNG mask (OpenAI only). TRANSPARENT pixels mark the region to regenerate; opaque pixels are preserved exactly. Supplying a mask forces the OpenAI backend.",
      },
      size: {
        type: "string",
        description: "Output size as WIDTHxHEIGHT, e.g. '1024x1536'; omit for the engine's choice. OpenAI (API key) takes '1024x1024', '1536x1024' or '1024x1536'. Grok and ChatGPT keep to its shape as nearly as they can, not its pixel count. The result says the size that came back.",
      },
      quality: {
        type: "boolean",
        description: "xAI only. Use grok-imagine-image-quality (higher fidelity, better preservation; ~10-20s). Defaults true for edits since preserving the original matters.",
      },
      provider: {
        type: "string",
        description: "Optional. Force a backend: 'grok' (xAI), 'chatgpt' (ChatGPT subscription, no masks), 'openai' (gpt-image-1 with an API key, supports masks), or 'local' (unsupported for editing). Omit to use the default.",
      },
    },
    required: ["prompt"],
  },
  async execute(args) {
    const prompt = String(args.prompt || "");
    if (!prompt.trim()) return err("Prompt is required — describe the change to make.");

    const imageRef = typeof args.image === "string" ? args.image.trim() : "";
    const sessionId = sessionIdOf(args);
    const maskRef = typeof args.mask === "string" ? args.mask.trim() : "";
    const size = sizeArg(args.size);
    if (size === "invalid") return err(`size must be WIDTHxHEIGHT (such as 1024x1536) or auto, not "${String(args.size)}".`);
    let loaded: LoadedImage | null = null;
    let mask: LoadedImage | null = null;
    try {
      loaded = imageRef ? await loadImage(imageRef, sessionId) : null;
      if (loaded && pickedFileOf(args)) loaded.source += " (the most recent image: the call named none that is here)";
      if (loaded && maskRef) mask = await loadImage(maskRef, sessionId);
    } catch (e) {
      return mediaCallFailed(e, "Could not load the image to edit");
    }
    if (!loaded) {
      return err(imageRef
        ? `Could not load the source image: ${imageRef}`
        : "No source image to edit. Attach a photo (or pass `image`) for edit_image to modify.");
    }
    if (maskRef && !mask) return err(`Could not load the mask image: ${maskRef}`);

    const image: EditSource = { ...loaded, ...(await onSolidBackground(loaded.buf, loaded.mime)), shape: await measured(loaded.buf) };
    const quality = args.quality === undefined ? true : Boolean(args.quality);

    const resolved = await resolveMediaProvider(args.provider as string | undefined, "image", sessionId);
    const { provider, apiKey, forced, note, refusal } = resolved;

    // Mask = pixel-locked editing, which only OpenAI gpt-image-1 supports. Never
    // silently route a masked request to xAI (which would ignore the mask).
    if (mask) {
      if (forced && provider !== "openai") {
        return err(
          `Masked edits run on OpenAI gpt-image-1 (API key) only — ${mediaProviderLabel(provider)} editing ` +
          `has no mask support. Drop the mask to edit on ${provider}, or connect an OpenAI API key.`,
        );
      }
      const openai = provider === "openai" ? resolved : await resolveMediaProvider("openai");
      if (openai.refusal) {
        return err(`${openai.refusal} Masked edits run only on an OpenAI API key (gpt-image-1); drop the mask for a prompt-only edit on a ChatGPT or SuperGrok sign-in.`);
      }
      if (!openai.apiKey) {
        return err(
          "Masked editing needs OpenAI (gpt-image-1) — the only backend that regenerates just the masked " +
          "region. Connect OpenAI in Settings → Providers" +
          (paidMediaApisAllowed() ? "" : ` and turn on '${PAID_MEDIA_SETTING_LABEL}' in Settings → Media (billed per image)`) +
          ", or drop the mask to do a prompt-only edit on your current provider.",
        );
      }
      try { return await editViaOpenai(prompt, openai.apiKey, image, mask, size); }
      catch (e) { return mediaCallFailed(e, "OpenAI image edit failed"); }
    }
    if (refusal) return err(refusal);

    // No mask — prompt-driven edit on the resolved backend.
    if (provider === "xai" && apiKey) {
      try { return withMediaNote(await editViaXai(prompt, apiKey, image, quality, size), note); }
      catch (e) { return mediaCallFailed(e, "xAI image edit failed"); }
    }
    if (provider === "codex" && apiKey) return withMediaNote(await editViaCodex(prompt, apiKey, image, size), note);
    if (provider === "openai" && apiKey) {
      try { return withMediaNote(await editViaOpenai(prompt, apiKey, image, null, size), note); }
      catch (e) { return mediaCallFailed(e, "OpenAI image edit failed"); }
    }
    if (!forced && !paidMediaApisAllowed()) return err(noFreeMediaMessage("edit"));
    return err(
      provider === "local"
        ? "Local Stable Diffusion has no image-edit endpoint — editing needs xAI Grok, a ChatGPT sign-in or OpenAI. Connect one in Settings → Providers."
        : `${mediaProviderLabel(provider)} isn't connected. Connect it in Settings → Providers to edit images.`,
    );
  },
};
