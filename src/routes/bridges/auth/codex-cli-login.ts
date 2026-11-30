// Persistent CLI-native login writes ~/.codex/auth.json. This is separate
// from the encrypted LAX OAuth envelope and from build_app's temporary
// just-in-time mirror. The Settings panel triggers the CLI login without
// requiring the user to open Terminal (POST /api/auth/openai/cli-login and
// cli-login-cancel, routed by core-openai.ts).
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { safeErrorMessage } from "../../../server-utils.js";
import { createLogger } from "../../../logger.js";
import { npmAugmentedEnv } from "../../../anthropic-client/cli-path.js";

const logger = createLogger("routes.bridges.auth");

type Json = (status: number, data: unknown) => void;

let codexCliLoginProc: ChildProcess | null = null;

/** Start `codex login` and answer with the sign-in URL it prints. */
export async function startCodexCliLogin(json: Json): Promise<void> {
  try {
    const env = npmAugmentedEnv();
    try { execSync("codex --version", { timeout: 5000, stdio: "pipe", env }); }
    catch { json(400, { error: "Codex CLI not installed. Install it first." }); return; }

    if (codexCliLoginProc && codexCliLoginProc.exitCode === null) {
      try { codexCliLoginProc.kill(); } catch {}
    }
    // --device-auth prints a verification URL + code; the user opens
    // the URL in their existing browser, types the code, and the CLI
    // completes the flow + writes ~/.codex/auth.json. Avoids the
    // browser-spawn dance that some CLIs use, which doesn't work
    // cleanly when LAX spawns the process from a non-interactive
    // parent.
    const proc = spawn("codex", ["login"], { shell: true, stdio: ["pipe", "pipe", "pipe"], detached: false, windowsHide: true, env });
    codexCliLoginProc = proc;
    proc.on("exit", code => { logger.info(`[cli-login] codex login exited (${code})`); if (codexCliLoginProc === proc) codexCliLoginProc = null; });

    // OpenAI OAuth URLs we expect codex to print. Broad enough to cover
    // chat.openai.com, platform.openai.com, auth.openai.com, and the
    // chatgpt.com host the subscription flow uses.
    const urlRegex = /https?:\/\/(?:auth\.openai\.com|platform\.openai\.com|chat\.openai\.com|chatgpt\.com|openai\.com)\/[^\s'"<>]+/i;
    let captured = "";
    let buffered = "";
    const stripAnsi = (s: string) => s.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
    const onChunk = (chunk: Buffer) => {
      const clean = stripAnsi(chunk.toString());
      buffered += clean;
      if (!captured) {
        const m = buffered.match(urlRegex);
        if (m) captured = m[0].replace(/[)\].,;]+$/, "");
      }
      logger.info(`[cli-login] codex output: ${clean.slice(0, 400).replace(/\n/g, "\\n")}`);
    };
    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);

    const deadline = Date.now() + 8000;
    while (!captured && Date.now() < deadline && proc.exitCode === null) await new Promise(r => setTimeout(r, 100));

    if (captured) {
      logger.info(`[cli-login] captured OpenAI OAuth URL`);
      json(200, { ok: true, authUrl: captured });
    } else {
      try { proc.kill(); } catch {}
      json(500, { error: "Could not capture login URL from `codex login` within 8s. Run `codex login` in a terminal instead." });
    }
  } catch (e) { json(500, { error: safeErrorMessage(e) }); }
}

/** Stop a `codex login` still waiting for the user. */
export function cancelCodexCliLogin(): void {
  if (codexCliLoginProc && codexCliLoginProc.exitCode === null) {
    try { codexCliLoginProc.kill(); } catch {}
    codexCliLoginProc = null;
  }
}
