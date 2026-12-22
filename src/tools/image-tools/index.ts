/**
 * Image / video generation tools — aggregator.
 *
 * The 3 tool definitions live in src/tools/image-tools/:
 *   generate-image.ts — generate_image (xAI / ChatGPT / OpenAI / local SD)
 *   edit-image.ts     — edit_image (xAI / ChatGPT / OpenAI gpt-image-1 masked edit)
 *   codex-images.ts   — the ChatGPT-subscription call both use
 *   generate-video.ts — generate_video (xAI Grok Imagine / local CogVideoX)
 *   generate-video-args.ts — its argument schema, and how a call's values are read
 *   xai-video-models.ts — what each xAI video model takes, and the request body
 *   xai-video-inputs.ts — reference images and pinned frames, as xAI takes them
 *   video-file.ts     — a saved clip's real frame size and closing frame
 *   shared.ts         — provider resolution, ok/err, recent-image fallback
 *   paid-media.ts     — the Settings → Media switch for paid API keys
 */

import type { ToolDefinition } from "../../types.js";
import { generateImageTool } from "./generate-image.js";
import { editImageTool } from "./edit-image.js";
import { generateVideoTool } from "./generate-video.js";

export { initImageTools } from "./shared.js";

export const imageTools: ToolDefinition[] = [generateImageTool, editImageTool, generateVideoTool];
