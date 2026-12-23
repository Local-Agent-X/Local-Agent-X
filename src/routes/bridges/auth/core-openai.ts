import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse, safeErrorMessage, safeParseBody } from "../../../server-utils.js";
import { createLogger } from "../../../logger.js";
import { execSync as _execSync } from "node:child_process";
import { npmAugmentedEnv, resetNpmAugmentedEnvCache } from "../../../anthropic-client/cli-path.js";
import { CODEX_BASE_URL } from "../../../codex-client/types.js";
import { cancelCodexCliLogin, startCodexCliLogin } from "./codex-cli-login.js";

const logger = createLogger("routes.bridges.auth");

export const handleCoreAuthRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // ── Auth ──
  if (method === "POST" && url.pathname === "/api/auth/login") {
    try {
      const { initiateOAuthLogin } = await import("../../../auth/index.js");
      const { authUrl, promise } = initiateOAuthLogin();
      promise.then(() => {
        logger.info("OAuth login completed");
        // Signing in with ChatGPT is the consent the web-access allowlist
        // records for the backend the subscription's tools call (images), as
        // connecting a built-in integration allows its API host: under strict
        // web access a run with nobody to click "Allow & retry" is otherwise
        // blocked at the first call. Chat itself is provider transport, not
        // gated by this list.
        ctx.security.egress.allow(new URL(CODEX_BASE_URL).hostname);
        ctx.broadcastAll({ type: "settings_changed", settings: { egress: ctx.security.egress.snapshot() } });
      }).catch((e) => logger.warn("OAuth login failed:", e.message));
      json(200, { ok: true, authUrl });
    } catch (e) { json(500, { error: safeErrorMessage(e) }); }
    return true;
  }
  // The browser is on another machine than this server: the user pastes the
  // address it ended on. The sign-in's own completion (above) does the rest.
  if (method === "POST" && url.pathname === "/api/auth/login/paste") {
    try {
      const body = await safeParseBody(req);
      const { pasteOAuthRedirect } = await import("../../../auth/index.js");
      await pasteOAuthRedirect(typeof body?.address === "string" ? body.address : "");
      json(200, { ok: true });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/auth/logout") {
    try {
      const { getAuthPath } = await import("../../../config.js");
      const { unlinkSync, existsSync } = await import("node:fs");
      const authPath = getAuthPath();
      if (existsSync(authPath)) unlinkSync(authPath);
      json(200, { ok: true });
    } catch (e) { json(500, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "GET" && url.pathname === "/api/auth/status") {
    const { loadTokens } = await import("../../../auth/index.js");
    const tokens = loadTokens();
    const operatorEntry = ctx.rbac.listTokens().find(t => t.id === "operator-default");
    const expiresAt = operatorEntry?.expiresAt || null;
    const daysRemaining = expiresAt ? Math.max(0, Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000))) : null;
    let cliInstalled = false;
    try { _execSync("codex --version", { timeout: 5000, stdio: "pipe", env: npmAugmentedEnv() }); cliInstalled = true; } catch {}
    // Persistent CLI-native auth is separate from LAX's encrypted OAuth
    // envelope. This status reports only whether ~/.codex/auth.json exists;
    // build_app may create a temporary mirror later for one subprocess run.
    let cliAuthenticated = false;
    if (cliInstalled) {
      try {
        const { existsSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { homedir } = await import("node:os");
        cliAuthenticated = existsSync(join(homedir(), ".codex", "auth.json"));
      } catch { /* leave cliAuthenticated=false on any fs error */ }
    }
    json(200, {
      authenticated: !!tokens || !!ctx.config.openaiApiKey,
      method: ctx.config.openaiApiKey ? "api_key" : tokens ? "oauth" : "none",
      tokenExpiresAt: expiresAt, tokenDaysRemaining: daysRemaining,
      tokenExpiringSoon: daysRemaining !== null && daysRemaining <= 7,
      cliInstalled,
      cliAuthenticated,
    }); return true;
  }
  if (method === "POST" && url.pathname === "/api/auth/openai/install-cli") {
    try {
      const { exec } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const { stdout, stderr } = await promisify(exec)("npm install -g @openai/codex", { timeout: 180_000 });
      resetNpmAugmentedEnvCache(); // re-detect in case the prefix changed
      let version = "unknown";
      try { version = _execSync("codex --version", { timeout: 5000, stdio: "pipe", env: npmAugmentedEnv() }).toString().trim(); } catch {}
      json(200, { ok: true, version, output: (stdout + stderr).slice(-500) });
    } catch (e) { json(500, { error: `Install failed: ${safeErrorMessage(e)}` }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/auth/openai/cli-login") {
    await startCodexCliLogin(json);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/auth/openai/cli-login-cancel") {
    cancelCodexCliLogin();
    json(200, { ok: true }); return true;
  }

  return false;
};
