import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sessionIdOf } from "../../workspace/paths.js";
import { pickedFileOf } from "../../tool-execution/internal-args.js";
import type { ToolDefinition, ToolResult } from "../../types.js";
import { canonicalFetch } from "../web-egress.js";
import { createLogger } from "../../logger.js";
import { getRuntimeConfig } from "../../config.js";
import { findRecentLocalImage, normalizeMediaProvider, okWithVideo, PROMPT_REFS_EARLIER_IMAGE, resolveMediaProvider, workspaceDir, mediaCallFailed } from "./shared.js";
import { ok, err } from "../result-helpers.js";
import { noFreeMediaMessage, paidMediaApisAllowed } from "./paid-media.js";
import { GENERATE_VIDEO_PARAMETERS, xaiOnlyArgsSet, xaiVideoOptions, type XaiVideoOptions } from "./generate-video-args.js";
import { xaiVideoBody } from "./xai-video-models.js";
import { pinnedFrame, videoImageLines, videoReferenceImages } from "./xai-video-inputs.js";
import { mp4FrameSize, saveLastFrame } from "./video-file.js";
import { readErrorBody } from "../../provider-error.js";
import { maskErrorText } from "../../security/secrets/index.js";

const xaiLogger = createLogger("image-tools.xai");

/** Video generation server URL — configurable via config.videoServerUrl */
function getVideoServerUrl(): string { return getRuntimeConfig().videoServerUrl; }

type XaiPollBody = {
  status?: string;
  model?: string;
  video?: { url?: string };
  url?: string;
  error?: string | { code?: string; message?: string };
  failure_reason?: string;
  message?: string;
};

/** Poll a submitted xAI job until it is done: the video's URL and the model
 *  xAI says made it, or the error to return. Grok Imagine videos run ~60-240s. */
async function awaitXaiVideo(requestId: string, headers: Record<string, string>): Promise<{ url: string; model?: string } | { error: string }> {
  const deadline = Date.now() + 6 * 60 * 1000;
  let lastStatus = "queued";
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    const poll = await canonicalFetch(`https://api.x.ai/v1/videos/${requestId}`, { headers });
    if (!poll.ok) {
      const { text: errText } = await readErrorBody(poll);
      return { error: `xAI video poll failed (${poll.status}): ${errText.slice(0, 500)}` };
    }
    const pollBody = await poll.json() as XaiPollBody;
    lastStatus = (pollBody.status || "").toLowerCase();
    if (lastStatus === "done") {
      const url = pollBody.video?.url || pollBody.url;
      return url ? { url, model: pollBody.model } : { error: `xAI video generation finished without a video URL. request=${requestId}` };
    }
    if (["failed", "error", "expired", "cancelled"].includes(lastStatus)) {
      const reason = maskErrorText(
        (typeof pollBody.error === "string" ? pollBody.error : [pollBody.error?.code, pollBody.error?.message].filter(Boolean).join(": ")) ||
        pollBody.failure_reason ||
        pollBody.message ||
        "no reason returned by xAI");
      xaiLogger.error(`[xai-video] STATUS=${lastStatus} reason=${reason} request=${requestId} full=${JSON.stringify(pollBody).slice(0, 800)}`);
      return { error: `xAI video generation ${lastStatus} (${reason}). request=${requestId}` };
    }
  }
  return { error: `xAI video generation timed out (last status: ${lastStatus})` };
}

/** Generate video via xAI Grok Imagine (async polling).
 *  POST /v1/videos/generations returns { request_id }, then we poll
 *  GET /v1/videos/{request_id} until status=done. Final body has the
 *  video URL, which we fetch and save as MP4. What a model takes is
 *  xai-video-models.ts; when xAI says no, its answer is the result, and no
 *  other model, resolution or backend is tried in its place. */
async function generateViaXaiVideo(prompt: string, apiKey: string, call: XaiVideoOptions, args: Record<string, unknown>): Promise<ToolResult> {
  const headers = { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` };
  const sessionId = sessionIdOf(args), usedFallback = pickedFileOf(args) !== undefined;

  const first = call.firstFrame ? await pinnedFrame("first_frame", call.firstFrame, sessionId, args) : undefined;
  if (first && "error" in first) return err(first.error);
  const last = call.lastFrame ? await pinnedFrame("last_frame", call.lastFrame, sessionId, args) : undefined;
  if (last && "error" in last) return err(last.error);
  const { refs, sources: refSources } = await videoReferenceImages(call.referenceImages, sessionId, args);

  const request = xaiVideoBody({
    model: call.model, prompt, seconds: call.seconds, resolution: call.resolution, aspectRatio: call.aspectRatio,
    firstFrame: first?.url, lastFrame: last?.url, referenceImages: refs,
  });
  if ("error" in request) return err(request.error);

  xaiLogger.info(`[xai-video] submitting prompt="${prompt.slice(0, 80)}" model=${call.model} duration=${request.seconds} resolution=${call.resolution ?? "default"} refs=${refs.length} first=${!!first} last=${!!last}`);
  const submit = await canonicalFetch("https://api.x.ai/v1/videos/generations", {
    method: "POST",
    headers: { ...headers, "x-idempotency-key": randomUUID() },
    body: JSON.stringify(request.body),
    timeoutMs: 60_000,
  });
  if (!submit.ok) {
    const { text: errText } = await readErrorBody(submit);
    xaiLogger.error(`[xai-video] SUBMIT FAILED (${submit.status}): ${errText.slice(0, 500)}`);
    return err(`xAI video submit failed (${submit.status}): ${errText.slice(0, 500)}`);
  }
  const submitted = await submit.json() as { request_id?: string };
  const requestId = submitted.request_id;
  if (!requestId) return err("xAI video response missing request_id");

  const made = await awaitXaiVideo(requestId, headers);
  if ("error" in made) return err(made.error);

  // The provider names the download host; canonicalFetch pins and allowlists it.
  const vidRes = await canonicalFetch(made.url, { timeoutMs: 60_000 });
  if (!vidRes.ok) return ok(`Video generated!\nPrompt: ${prompt}\nView: ${made.url}\n(Could not save locally)`);
  const buffer = Buffer.from(await vidRes.arrayBuffer());
  const videosDir = workspaceDir("videos");
  if (!existsSync(videosDir)) mkdirSync(videosDir, { recursive: true });
  const filename = `grok_${Date.now()}.mp4`;
  const savePath = join(videosDir, filename);
  writeFileSync(savePath, buffer);

  // The size is read off the saved file, never taken from what was asked for:
  // a provider may render smaller than the request without saying so.
  const size = mp4FrameSize(buffer);
  const frame = call.saveLastFrame ? await saveLastFrame(savePath) : undefined;
  const usedModel = made.model && made.model !== call.model ? `${made.model} (asked for ${call.model})` : call.model;
  const lines = [
    `Video generated via Grok Imagine!`,
    `Prompt: ${prompt}`,
    `Model: ${usedModel}`,
    `Duration: ${request.seconds}s${request.durationNote ? ` (${request.durationNote})` : ""}`,
    `Resolution requested: ${call.resolution ?? "not set (xAI's default)"}`,
    `Actual size: ${size ? `${size.width}x${size.height}` : "unknown (the MP4 header could not be read)"}`,
    ...videoImageLines(first?.source, last?.source, refSources, usedFallback),
    ...(frame ? ["path" in frame ? `Last frame saved: ${frame.path} (pass it as first_frame to continue from this clip)` : `Last frame not saved: ${frame.reason}`] : []),
    `Saved: ${savePath}`,
    `View: /videos/${filename}`,
  ];
  return okWithVideo(lines.join("\n"), savePath);
}

/** The closing-frame line of a local clip's result, when one was asked for. */
async function lastFrameLine(savePath: string): Promise<string> {
  const frame = await saveLastFrame(savePath);
  return "path" in frame ? `\nLast frame saved: ${frame.path}` : `\nLast frame not saved: ${frame.reason}`;
}

/** Generate video on the local CogVideoX server (config.videoServerUrl).
 *  `forced` is a call that named this backend, so a server that is not running
 *  is its own error and not the list of free backends. */
async function generateViaLocalServer(prompt: string, args: Record<string, unknown>, forced: boolean): Promise<ToolResult> {
  const numFrames = Math.min(81, Math.max(17, Number(args.num_frames) || 49));
  const steps = Math.min(80, Math.max(20, Number(args.steps) || 50));

  // Check if video server is running
  try {
    const healthRes = await canonicalFetch(`${getVideoServerUrl()}/health`, { timeoutMs: 2000, operatorLocalService: getVideoServerUrl() });
    if (!healthRes.ok) throw new Error("not ok");
  } catch {
    if (!forced && !paidMediaApisAllowed()) return err(noFreeMediaMessage("video"));
    return err(
      "Video server is not running.\n" +
      "Start it with bash: python workspace/sd-server/video-server.py\n" +
      "(First run downloads CogVideoX model ~4GB, takes a few minutes)"
    );
  }

  try {
    const res = await canonicalFetch(`${getVideoServerUrl()}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, num_frames: numFrames, steps }),
      timeoutMs: 300_000, // 5 min — video gen is slow
      operatorLocalService: getVideoServerUrl(),
    });

    if (!res.ok) {
      const { text: errBody } = await readErrorBody(res);
      return err(`Video generation failed: ${errBody.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      filename: string;
      path: string;
      size: number;
      frames: number;
      prompt: string;
    };

    const localUrl = `http://127.0.0.1:${getRuntimeConfig().port}/videos/${data.filename}`;
    const savePath = join(workspaceDir("videos"), data.filename);

    return okWithVideo(
      `Video generated!\n` +
      `Prompt: ${prompt}\n` +
      `Frames: ${data.frames} (~${Math.round(data.frames / 8)}s at 8fps)\n` +
      `Size: ${Math.round(data.size / 1024)}KB\n` +
      `View: ${localUrl}\n` +
      `Saved: ${savePath}` +
      (args.save_last_frame === true ? await lastFrameLine(savePath) : ""),
      savePath,
    );
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.includes("timeout")) {
      return err("Video generation timed out (>5 min). Try fewer frames or steps.");
    }
    return err(`Video generation failed: ${msg}`);
  }
}

/** The reference image of a call that names none though its prompt points at an
 *  earlier picture ("this photo", "her"): the most recent local image. The safety
 *  net for Grok-4's unreliable tool use, when it forgets to thread the attached
 *  image into a follow-up call. A call that pins a frame named its image itself,
 *  so nothing is guessed for it, nor for the local engine, which takes none. */
function referenceLeftOut(args: Record<string, unknown>): { arg: string; path: string } | null {
  const { firstFrame, lastFrame, referenceImages } = xaiVideoOptions(args);
  if (firstFrame || lastFrame || referenceImages?.some((one) => one.trim()) || !PROMPT_REFS_EARLIER_IMAGE.test(String(args.prompt || ""))) return null;
  if (normalizeMediaProvider(args.provider as string | undefined) === "local") return null;
  const path = findRecentLocalImage();
  return path ? { arg: "reference_images", path } : null;
}

export const generateVideoTool: ToolDefinition = {
  name: "generate_video",
  picksFile: referenceLeftOut,
  compactDescription: "Generate a short MP4 video from a prompt: xAI Grok Imagine when connected (an API key only if the user allows paid keys), else local CogVideoX. On WhatsApp/Telegram it is auto-delivered — never call send_video too.",
  description:
    "Generate a short video from a text prompt. Defaults to xAI Grok Imagine whenever xAI is connected, whatever the chat model " +
    "(~60-240s, up to 15s duration, optional reference images; ChatGPT has no video here). " +
    "On xAI, `model` picks the generator, `resolution` and `aspect_ratio` the output, `first_frame` the exact image the clip opens on, " +
    "and `save_last_frame` also saves the clip's closing frame as a PNG, which a following call takes as its `first_frame` so one shot continues into the next. " +
    "If xAI refuses a model, resolution or combination, its error is the result: report it, never retry with something lesser unasked. " +
    "An xAI API key (paid per video) is used only when the user has turned on 'Allow paid API keys for images and video' in Settings → Media; " +
    "the SuperGrok sign-in always works, and a request for a paid backend while it is off is refused — tell the user, do not retry another way. " +
    "Otherwise falls back to local CogVideoX (must be running on port 7861, ~6 second outputs, prompt only). " +
    "Pass `provider` to force a backend for one call. Videos saved as MP4. " +
    "On WhatsApp/Telegram the generated video is delivered to the user automatically — do NOT also call send_video for it.",
  parameters: GENERATE_VIDEO_PARAMETERS,
  async execute(args) {
    const prompt = String(args.prompt || "");
    if (!prompt.trim()) return err("Prompt is required.");

    // Resolve backend: explicit override → Grok when connected → local
    // CogVideoX, the only local video path.
    const { provider, apiKey, forced, refusal } = await resolveMediaProvider(args.provider as string | undefined, "video");
    if (forced && (provider === "openai" || provider === "codex")) {
      return err(`${provider === "codex" ? "ChatGPT" : "OpenAI"} has no video API here — use 'grok' or 'local' for video.`);
    }
    if (refusal) return err(refusal);
    if (forced && provider === "xai" && !apiKey) {
      return err("Grok/xAI isn't connected — connect it in Settings, or omit the provider override to use the default.");
    }
    if (provider === "xai" && apiKey) {
      // A failed xAI call is the answer. It is never retried on local
      // CogVideoX, which would return a different clip than the one asked for.
      try {
        return await generateViaXaiVideo(prompt, apiKey, xaiVideoOptions(args), args);
      } catch (e) {
        return mediaCallFailed(e, "xAI video generation failed");
      }
    }

    const xaiOnly = xaiOnlyArgsSet(args);
    if (xaiOnly.length > 0) {
      return err(
        `${xaiOnly.join(", ")} only work${xaiOnly.length === 1 ? "s" : ""} on xAI Grok Imagine, and this call would run on local CogVideoX, which takes a prompt and nothing else. ` +
        `Connect Grok in Settings → AI & Models (the SuperGrok sign-in), or leave ${xaiOnly.length === 1 ? "it" : "them"} out.`,
      );
    }
    return generateViaLocalServer(prompt, args, forced);
  },
};
