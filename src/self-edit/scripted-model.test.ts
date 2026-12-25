import { afterEach, describe, expect, it } from "vitest";
import { SCRIPTED_REPLY, startScriptedModel, type ScriptedModel } from "./scripted-model.js";

let model: ScriptedModel;
afterEach(() => model.close());

const post = (path: string, body: string): Promise<Response> =>
  fetch(`${model.env.LAX_OLLAMA_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body });

describe("the gates' scripted model", () => {
  it("streams its one reply in the chat format, ended as the format ends", async () => {
    model = await startScriptedModel();
    const res = await post("/v1/chat/completions", JSON.stringify({ stream: true, messages: [] }));
    const lines = (await res.text()).split("\n\n").filter(Boolean).map((l) => l.replace(/^data: /, ""));

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(lines.pop()).toBe("[DONE]");
    const choices = lines.map((l) => (JSON.parse(l) as { choices: { delta: { content?: string }; finish_reason: string | null }[] }).choices);
    expect(choices.flat().map((c) => c.delta.content ?? "").join("")).toBe(SCRIPTED_REPLY);
    expect(choices.flat().at(-1)?.finish_reason).toBe("stop");
  });

  it("answers a request that does not stream in one piece", async () => {
    model = await startScriptedModel();
    const res = await post("/v1/chat/completions", JSON.stringify({ messages: [] }));
    expect(await res.json()).toMatchObject({ choices: [{ message: { content: SCRIPTED_REPLY }, finish_reason: "stop" }] });
  });

  it("refuses what is not a chat request, and is no other kind of server", async () => {
    model = await startScriptedModel();
    expect((await post("/v1/chat/completions", "not json")).status).toBe(400);
    expect((await post("/api/generate", "{}")).status).toBe(404);
  });

  it("is reachable from this machine only, and gone once closed", async () => {
    model = await startScriptedModel();
    expect(new URL(model.env.LAX_OLLAMA_URL).hostname).toBe("127.0.0.1");
    model.close();
    await expect(post("/v1/chat/completions", "{}")).rejects.toThrow();
  });
});
