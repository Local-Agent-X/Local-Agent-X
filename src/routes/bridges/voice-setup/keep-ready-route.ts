// GET /api/voices/keep-ready: "Keep voice ready" as it stands for the voice in
// use, set by the user or decided by the machine, with the reason
// (src/voice/keep-ready.ts). The Settings switch saves through /api/settings
// (voiceKeepReady); this route only reads.
import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse, safeErrorMessage } from "../../../server-utils.js";

export const handleKeepVoiceReadyRoutes: RouteHandler = async (method, url, req, res) => {
  if (method !== "GET" || url.pathname !== "/api/voices/keep-ready") return false;
  try {
    const { describeKeepVoiceReady } = await import("../../../voice/keep-ready.js");
    jsonResponse(res, 200, await describeKeepVoiceReady(), req);
  } catch (e) {
    jsonResponse(res, 500, { error: safeErrorMessage(e) }, req);
  }
  return true;
};
