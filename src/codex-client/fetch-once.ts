import { createLogger } from "../logger.js";
import { connectTimeout } from "../providers/connect-timeout.js";
import { ProviderHttpError, providerErrorFields } from "../provider-error.js";
import { redactCredentials } from "../security/secrets/index.js";
import { recordProviderUsage } from "../providers/usage-windows.js";
import { refuseCloudModelSend } from "../session/private-session.js";

const logger = createLogger("codex-client.fetch");

export interface FetchOnceInput {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}

export async function fetchCodexOnce(input: FetchOnceInput): Promise<Response> {
  const { url, headers, body, signal } = input;
  if (signal?.aborted) throw new Error("Provider request aborted before dispatch");
  refuseCloudModelSend("The chat model", { provider: "codex", baseUrl: url, model: String(body.model ?? "") });

  const conn = connectTimeout(120_000, signal, "Provider");
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: conn.signal,
    });
    conn.clear();
    // A refusal carries the spent window too, so every reply is read.
    recordProviderUsage("codex", res.headers);
    if (res.ok) return res;

    const errText = await res.text();
    // The status, the wait the reply asked for and its error code travel on
    // the thrown error, for the adapter to put on its error chunk.
    const fields = providerErrorFields(res.status, res.headers, errText);
    if (res.status === 401 || res.status === 403) {
      logger.error(`[provider] auth ${res.status}:`, redactCredentials(errText).slice(0, 300));
      throw new ProviderHttpError(
        `Provider auth failed (HTTP ${res.status}): the connected session expired. Reconnect the provider to continue.`,
        fields,
      );
    }
    logger.error(`[provider] API error ${res.status}:`, redactCredentials(errText).slice(0, 500));
    throw new ProviderHttpError(`Provider API error ${res.status}: ${errText.slice(0, 500)}`, fields);
  } catch (error) {
    const timedOut = conn.timedOut();
    conn.clear();
    if (timedOut && !signal?.aborted) {
      throw new Error(`Provider connect timeout: ${(error as Error).message}`);
    }
    throw error;
  }
}
