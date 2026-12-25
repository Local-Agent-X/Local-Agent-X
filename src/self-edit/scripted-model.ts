/**
 * The model a trial server talks to while the gates check it: a small server on
 * loopback that speaks the OpenAI chat format and always gives one reply.
 *
 * The smoke gate asks whether the candidate's code still runs a turn from the
 * chat route to the model and back. With the user's own model behind it the
 * answer also hung on their sign-in, their quota and the provider being up, and
 * code nobody has checked yet was handed their credential. With this one every
 * install gets the same answer, on any provider and with none.
 *
 * Owns: the scripted model and the settings that point a server at it.
 * Does not own: starting the trial server, or judging what it says
 * (sandbox-gates.ts).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** All it ever says. The gate looks for this, so words the harness puts in the
 *  chat itself never pass for a model's reply. */
export const SCRIPTED_REPLY = "pong";

const MODEL_ID = "lax-scripted-model";

/** The trial server's settings.json: the local provider needs no credential,
 *  and finds its model at the address in `env` below. */
export const SCRIPTED_MODEL_SETTINGS = { provider: "local", model: MODEL_ID } as const;

export interface ScriptedModel {
  /** What the trial server's environment needs to find this model. */
  env: Record<string, string>;
  close(): void;
}

async function wantsStream(req: IncomingMessage): Promise<boolean> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return (JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { stream?: boolean }).stream === true;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function answerChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const head = { id: "scripted", created: 0, model: MODEL_ID };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!await wantsStream(req)) {
    const message = { role: "assistant", content: SCRIPTED_REPLY };
    sendJson(res, 200, { ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (choices: unknown[], extra: object = {}): void => {
    res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices, ...extra })}\n\n`);
  };
  send([{ index: 0, delta: { role: "assistant", content: SCRIPTED_REPLY }, finish_reason: null }]);
  send([{ index: 0, delta: {}, finish_reason: "stop" }]);
  send([], { usage });
  res.end("data: [DONE]\n\n");
}

/** Starts the scripted model on a loopback port the system picks. It never
 *  keeps this process alive. */
export async function startScriptedModel(): Promise<ScriptedModel> {
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      answerChat(req, res).catch(() => { if (!res.headersSent) sendJson(res, 400, { error: { message: "not a chat request" } }); else res.end(); });
    } else if (req.url === "/v1/models") {
      sendJson(res, 200, { object: "list", data: [{ id: MODEL_ID, object: "model" }] });
    } else {
      sendJson(res, 404, { error: { message: "no such route" } });
    }
  });
  await new Promise<void>((ready, failed) => {
    server.once("error", failed);
    server.listen(0, "127.0.0.1", ready);
  });
  server.unref();
  return {
    env: { LAX_OLLAMA_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
