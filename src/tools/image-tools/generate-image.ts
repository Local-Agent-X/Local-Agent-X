import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition, ToolResult } from "../../types.js";
import { canonicalFetch } from "../web-egress.js";
import { getRuntimeConfig } from "../../config.js";
import { okWithImage, resolveMediaProvider, mediaProviderLabel, withMediaNote, workspaceDir, mediaCallFailed } from "./shared.js";
import { ok, err } from "../result-helpers.js";
import { requestCodexImage } from "./codex-images.js";
import { noFreeMediaMessage, paidMediaApisAllowed } from "./paid-media.js";
import { CODEX_IMAGE_MODEL } from "../../codex-client/images.js";
import { sessionIdOf } from "../../tool-execution/internal-args.js";
import { readErrorBody } from "../../provider-error.js";
import { aspectArg, promptWithShape, sizeLine, xaiAspectOf, type Shape } from "./picture-size.js";

/** Stable Diffusion server URL — configurable via config.sdServerUrl */
function getSDServerUrl(): string { return getRuntimeConfig().sdServerUrl; }

/** Generate image via xAI Grok Imagine. */
async function generateViaXai(
  prompt: string,
  apiKey: string,
  asked: Shape | undefined,
  quality?: boolean,
): Promise<ToolResult> {
  const res = await canonicalFetch("https://api.x.ai/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: quality ? "grok-imagine-image-quality" : "grok-imagine-image",
      prompt,
      aspect_ratio: asked ? xaiAspectOf(asked) : "1:1",
      resolution: "1k",
    }),
    timeoutMs: 60_000,
  });
  if (!res.ok) {
    const { text: errText } = await readErrorBody(res);
    return err(`xAI image generation failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = (await res.json()) as { data: Array<{ url?: string; b64_json?: string }> };
  const first = data.data?.[0];
  if (!first?.url && !first?.b64_json) return err("xAI returned no image.");

  // Write into the canonical workspace images/ so the /images/<file> static
  // mount (served from config.workspace) finds it.
  const imagesDir = workspaceDir("images");
  if (!existsSync(imagesDir)) mkdirSync(imagesDir, { recursive: true });
  const filename = `grok_${Date.now()}.png`;
  const savePath = join(imagesDir, filename);

  let buffer: Buffer;
  if (first.b64_json) {
    buffer = Buffer.from(first.b64_json, "base64");
  } else {
    // The provider names the download host; canonicalFetch pins and allowlists it.
    const imgRes = await canonicalFetch(first.url!);
    if (!imgRes.ok) return ok(`Image generated!\nPrompt: ${prompt}\nView: ${first.url}\n(Could not save locally)`);
    buffer = Buffer.from(await imgRes.arrayBuffer());
  }
  writeFileSync(savePath, buffer);

  return okWithImage(
    `Image generated via Grok Imagine!\n` +
    `Prompt: ${prompt}\n` +
    `${await sizeLine(buffer, { asked })}\n` +
    `Saved: ${savePath}\n` +
    `View: /images/${filename}`,
    { b64: buffer.toString("base64"), path: savePath, question: `Generated image: ${prompt}` },
  );
}

/** Generate image via OpenAI DALL-E API */
async function generateViaOpenai(prompt: string, apiKey: string, asked: Shape | undefined): Promise<ToolResult> {
  const res = await canonicalFetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({ model: "dall-e-3", prompt, n: 1, size: "1024x1024", response_format: "url" }),
    timeoutMs: 60_000,
  });
  if (!res.ok) {
    const { text: errText } = await readErrorBody(res);
    return err(`OpenAI image generation failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = (await res.json()) as { data: Array<{ url: string; revised_prompt?: string }> };
  if (!data.data?.[0]?.url) return err("OpenAI returned no image.");

  const imageUrl = data.data[0].url;
  const imgRes = await canonicalFetch(imageUrl);
  if (!imgRes.ok) return ok(`Image generated!\nPrompt: ${prompt}\nView: ${imageUrl}\n(Could not save locally)`);

  const buffer = Buffer.from(await imgRes.arrayBuffer());
  // Same canonical images/ dir as the xAI path: the /images/<file> static
  // mount serves from config.workspace, so a cwd-relative "workspace/" lands
  // outside it in the packaged app and the returned URL 404s.
  const imagesDir = workspaceDir("images");
  if (!existsSync(imagesDir)) mkdirSync(imagesDir, { recursive: true });
  const filename = `dalle_${Date.now()}.png`;
  const savePath = join(imagesDir, filename);
  writeFileSync(savePath, buffer);

  return okWithImage(
    `Image generated via DALL-E!\n` +
    `Prompt: ${prompt}\n` +
    `${await sizeLine(buffer, { asked })}\n` +
    `Saved: ${savePath}\n` +
    `View: /images/${filename}`,
    { b64: buffer.toString("base64"), path: savePath, question: `Generated image: ${prompt}` },
  );
}

/** Generate via the ChatGPT subscription (the Codex backend's image route). */
async function generateViaCodex(prompt: string, token: string, asked: Shape | undefined): Promise<ToolResult> {
  const out = await requestCodexImage(token, promptWithShape(prompt, asked));
  if ("result" in out) return out.result;
  const imagesDir = workspaceDir("images");
  if (!existsSync(imagesDir)) mkdirSync(imagesDir, { recursive: true });
  const filename = `chatgpt_${Date.now()}.png`;
  const savePath = join(imagesDir, filename);
  writeFileSync(savePath, out.buffer);

  return okWithImage(
    `Image generated via ChatGPT (${CODEX_IMAGE_MODEL})!\n` +
    `Prompt: ${prompt}\n` +
    `${await sizeLine(out.buffer, { asked })}\n` +
    `Saved: ${savePath}\n` +
    `View: /images/${filename}`,
    { b64: out.buffer.toString("base64"), path: savePath, question: `Generated image: ${prompt}` },
  );
}

export const generateImageTool: ToolDefinition = {
  name: "generate_image",
  compactDescription: "Generate a NEW image from a text prompt; it cannot edit one (use edit_image). Uses the chat model's engine, else the Settings default; paid API keys only if the user allows them. `provider` forces a backend.",
  description:
    "Generate a NEW image from a text prompt — creates from scratch, does NOT see any existing image. " +
    "To MODIFY an image the user gave you (recolor, change/add/remove part of a photo), use edit_image instead — " +
    "this tool cannot edit and passing a reference image here is ignored. " +
    "Defaults to the engine of the model the user chats on: a Grok chat uses xAI Grok Imagine; a ChatGPT or OpenAI chat uses the ChatGPT subscription (gpt-image-2) when signed in, else OpenAI DALL-E (API key). " +
    "Any other chat uses the default engine from Settings → Media (Grok or ChatGPT), or the other one when that isn't connected (the result says so), else local Stable Diffusion. " +
    "Pass `provider` to force a specific backend for one call (e.g. user says 'make this with Grok'). " +
    "A paid API key (OpenAI, or xAI without the SuperGrok sign-in) is used only when the user has turned on 'Allow paid API keys for images and video' in Settings → Media; " +
    "otherwise only the ChatGPT and SuperGrok sign-ins and local Stable Diffusion are used, and a request for a paid backend is refused — tell the user, do not retry another way. " +
    "Use detailed prompts for best results.",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Detailed text description of the image to generate",
      },
      width: {
        type: "number",
        description: "Image width in pixels (default 512, max 1024) — only used for local SD",
      },
      height: {
        type: "number",
        description: "Image height in pixels (default 512, max 1024) — only used for local SD",
      },
      steps: {
        type: "number",
        description: "Number of diffusion steps (default 25) — only used for local SD",
      },
      guidance: {
        type: "number",
        description: "Guidance scale (default 7.5) — only used for local SD",
      },
      aspect: {
        type: "string",
        description: "Aspect ratio: square (1:1), landscape (16:9), portrait (9:16), 4:3, 3:4, 3:2, 2:3. Grok and ChatGPT keep to it (Grok's default is square); DALL-E makes squares only, and local SD takes width and height. The result says the size that came back.",
      },
      quality: {
        type: "boolean",
        description: "Use grok-imagine-image-quality (higher fidelity, ~10-20s) instead of the default grok-imagine-image (~5-10s). Only applies to xAI backend.",
      },
      provider: {
        type: "string",
        description: "Optional. Force a backend for this one image: 'grok' (xAI), 'chatgpt' (ChatGPT subscription), 'openai' (DALL-E, paid API key), or 'local' (Stable Diffusion). Omit to use the default. Pass this when the user names a generator.",
      },
    },
    required: ["prompt"],
  },
  async execute(args) {
    const prompt = String(args.prompt || "");
    if (!prompt.trim()) return err("Prompt is required.");

    const { provider, apiKey, forced, note, refusal } = await resolveMediaProvider(args.provider as string | undefined, "image", sessionIdOf(args));
    if (refusal) return err(refusal);
    if (forced && provider !== "local" && !apiKey) {
      return err(`${mediaProviderLabel(provider)} isn't connected — connect it in Settings, or omit the provider override to use the default.`);
    }

    const asked = aspectArg(args.aspect);
    if (provider === "xai" && apiKey) {
      try { return withMediaNote(await generateViaXai(prompt, apiKey, asked, Boolean(args.quality)), note); }
      catch (e) { return mediaCallFailed(e, "xAI image generation failed"); }
    }

    if (provider === "codex" && apiKey) return withMediaNote(await generateViaCodex(prompt, apiKey, asked), note);

    if (provider === "openai" && apiKey) {
      try { return withMediaNote(await generateViaOpenai(prompt, apiKey, asked), note); }
      catch (e) { return mediaCallFailed(e, "OpenAI image generation failed"); }
    }

    // Fall back to local Stable Diffusion
    const width = Math.min(1024, Math.max(256, Number(args.width) || 512));
    const height = Math.min(1024, Math.max(256, Number(args.height) || 512));
    const steps = Math.min(50, Math.max(10, Number(args.steps) || 25));
    const guidance = Number(args.guidance) || 7.5;

    try {
      const healthRes = await canonicalFetch(`${getSDServerUrl()}/health`, { timeoutMs: 2000, operatorLocalService: getSDServerUrl() });
      if (!healthRes.ok) throw new Error("not ok");
    } catch {
      if (!forced && !paidMediaApisAllowed()) return err(noFreeMediaMessage("image"));
      return err(
        "No API image generation available and Stable Diffusion server is not running.\n" +
        "Start it with bash: python workspace/sd-server/server.py\n" +
        "(First run downloads the model ~4GB, takes a few minutes)"
      );
    }

    try {
      const res = await canonicalFetch(`${getSDServerUrl()}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, width, height, steps, guidance }),
        timeoutMs: 120_000,
        operatorLocalService: getSDServerUrl(),
      });

      if (!res.ok) {
        const { text: errBody } = await readErrorBody(res);
        return err(`Image generation failed: ${errBody.slice(0, 300)}`);
      }

      const data = (await res.json()) as {
        filename: string;
        path: string;
        size: number;
        width: number;
        height: number;
        prompt: string;
      };

      const localUrl = `http://127.0.0.1:${getRuntimeConfig().port}/images/${data.filename}`;
      const savePath = join(workspaceDir("images"), data.filename);
      const text =
        `Image generated!\n` +
        `Prompt: ${prompt}\n` +
        `Size: ${data.width}x${data.height} | Steps: ${steps}\n` +
        `View: ${localUrl}\n` +
        `Saved: ${savePath}`;

      // Read the file the SD server wrote so the bytes ride `_image` and the
      // bridge can forward it. Fall back to text-only if the read fails.
      try {
        return okWithImage(text, { b64: readFileSync(savePath).toString("base64"), path: savePath, question: `Generated image: ${prompt}` });
      } catch {
        return ok(text);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.includes("timeout")) {
        return err("Image generation timed out (>2 min). Try fewer steps or smaller size.");
      }
      return err(`Image generation failed: ${msg}`);
    }
  },
};
