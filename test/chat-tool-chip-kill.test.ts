// @vitest-environment happy-dom
//
// The Kill button on a tool chip ("a prior op is still running"). It posted to
// /api/op/kill without the bearer token, so the server answered 401, the button
// read "failed" for good, and the op kept running. Runs the real page scripts
// against a fetch that refuses an unauthenticated call the way
// src/server/request-auth.ts does and otherwise answers in the shapes of
// POST /api/op/kill (src/routes/chat/auto-delegate-routes.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = (name: string) => readFileSync(join(here, "../public/js", name), "utf8");

const TOKEN = "test-token";
const CHIP = {
  kind: "blocked-by-op",
  label: "Prior op in flight",
  detail: "import them",
  opId: "op-1",
  actions: [{ label: "Kill", tool: "op_kill", args: { op_id: "op-1" } }],
};

type Reply = { status: number; body: unknown } | Error;
let reply: Reply;
const fetchStub = vi.fn(async (_url: string, init?: RequestInit) => {
  if (reply instanceof Error) throw reply;
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return Response.json(reply.body, { status: reply.status });
});

/** The page's scripts in app.html's order, sharing one scope as they do there. */
function renderChip(chip: unknown, token = TOKEN): HTMLElement {
  const { appendToolChip } = new Function("AUTH_TOKEN", "API",
    [script("shared-escape.js"), script("shared-api.js"), script("chat-tool-cards.js")].join("\n")
    + "\nreturn { appendToolChip };")(token, "") as { appendToolChip: (el: HTMLElement, chip: unknown) => void };
  const body = document.createElement("div");
  body.innerHTML = '<div class="tool-card"></div>';
  appendToolChip(body, chip);
  return body.querySelector<HTMLElement>(".tool-chip")!;
}

const killButton = (chip: HTMLElement) => chip.querySelector<HTMLButtonElement>("button.chip-action")!;

async function click(btn: HTMLButtonElement) {
  btn.click();
  expect(btn.disabled).toBe(true);
  await vi.waitFor(() => expect(btn.textContent).not.toBe("…"));
}

beforeEach(() => {
  fetchStub.mockClear();
  reply = { status: 200, body: { ok: true } };
  vi.stubGlobal("fetch", fetchStub);
});
afterEach(() => vi.unstubAllGlobals());

describe("tool chip Kill button", () => {
  it("sends the op id with the page's bearer token", async () => {
    await click(killButton(renderChip(CHIP)));
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBe("/api/op/kill");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ op_id: "op-1" });
  });

  it("reads 'killed' and stays disabled on success", async () => {
    const btn = killButton(renderChip(CHIP));
    await click(btn);
    expect(btn.textContent).toBe("killed");
    expect(btn.disabled).toBe(true);
  });

  it("says the op is not running when the server refuses, and can be tried again", async () => {
    reply = { status: 200, body: { ok: false } };
    const btn = killButton(renderChip(CHIP));
    await click(btn);
    expect(btn.textContent).toBe("not running");
    expect(btn.title).toMatch(/already finished|no longer exists/);
    expect(btn.disabled).toBe(false);

    reply = { status: 200, body: { ok: true } };
    await click(btn);
    expect(btn.textContent).toBe("killed");
    expect(btn.title).toBe("");
  });

  it("carries the server's own error when it sends one, and can be tried again", async () => {
    reply = { status: 400, body: { ok: false, error: "op_id required" } };
    const btn = killButton(renderChip(CHIP));
    await click(btn);
    expect(btn.textContent).toBe("failed");
    expect(btn.title).toBe("op_id required");
    expect(btn.disabled).toBe(false);
  });

  it("does not claim the op stopped when the token is refused", async () => {
    const btn = killButton(renderChip(CHIP, "stale"));
    await click(btn);
    expect(btn.textContent).toBe("failed");
    expect(btn.title).toBe("Unauthorized");
    expect(btn.disabled).toBe(false);
  });

  it("reads 'error' and can be tried again when the request fails", async () => {
    reply = new TypeError("Failed to fetch");
    const btn = killButton(renderChip(CHIP));
    await click(btn);
    expect(btn.textContent).toBe("error");
    expect(btn.disabled).toBe(false);
  });

  it("renders a chip without actions with its label and detail and no button", () => {
    const { actions: _actions, ...plain } = CHIP;
    const chip = renderChip(plain);
    expect(chip.getAttribute("data-op-id")).toBe("op-1");
    expect(chip.querySelector(".chip-label")!.textContent).toBe("Prior op in flight");
    expect(chip.querySelector(".chip-detail")!.textContent).toBe("import them");
    expect(chip.querySelector("button")).toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
