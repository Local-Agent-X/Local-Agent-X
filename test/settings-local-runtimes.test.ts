import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(join(process.cwd(), "public/js/settings-local-runtimes.js"), "utf8");

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function loadUi(options: {
  apiJson?: (path: string) => Promise<unknown>;
  apiPost?: (path: string, body: unknown) => Promise<unknown>;
  list?: Record<string, unknown>;
} = {}) {
  const listeners: Array<(event: unknown) => void> = [];
  const list = options.list ?? {
    dataset: {},
    innerHTML: "",
    addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.push(listener),
  };
  const document = { getElementById: (id: string) => id === "local-runtimes-list" ? list : null };
  const factory = new Function(
    "document", "apiJson", "apiPost", "apiFetch", "esc", "window",
    `${source}; return { loadLocalRuntimesEditor, verifyLocalRuntime, localCertificationResultHtml };`,
  );
  return {
    list,
    listeners,
    ui: factory(
      document,
      options.apiJson ?? (async () => ({ manual: [], runtimes: [] })),
      options.apiPost ?? (async () => ({ ok: true })),
      async () => ({ ok: true }),
      escapeHtml,
      {},
    ) as {
      loadLocalRuntimesEditor: () => Promise<void>;
      verifyLocalRuntime: (button: unknown) => Promise<void>;
      localCertificationResultHtml: (result: unknown) => string;
    },
  };
}

describe("local-runtime settings verification UI", () => {
  it("always renders automatic discoveries while preserving manual empty state", async () => {
    const { ui, list, listeners } = loadUi({
      apiJson: async () => ({
        manual: [],
        runtimes: [{
          id: "ollama@127.0.0.1:11434",
          label: "Ollama",
          endpoint: { baseUrl: "http://127.0.0.1:11434" },
          models: [{
            id: "model-a", contextWindow: 8192, tools: true,
            certification: { status: "unverified" },
          }],
        }],
      }),
    });
    await ui.loadLocalRuntimesEditor();
    await ui.loadLocalRuntimesEditor();

    expect(listeners).toHaveLength(1);
    expect(String(list.innerHTML)).toContain("DISCOVERED");
    expect(String(list.innerHTML)).toContain("model-a");
    expect(String(list.innerHTML)).toContain(">Verify<");
    expect(String(list.innerHTML)).toContain("No manual runtimes yet");
    expect(source).not.toMatch(/showModal|<dialog|createElement\(['"]dialog/);
  });

  it("keeps one inline progress/result surface and posts only runtimeId plus model", async () => {
    let release!: (value: unknown) => void;
    const apiPost = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const { ui } = loadUi({ apiPost });
    const resultEl = { style: { display: "none" }, innerHTML: "" };
    const badge = { className: "status-badge", innerHTML: "" };
    const row = { querySelector: (selector: string) => selector.includes("result") ? resultEl : badge };
    const attrs: Record<string, string> = {
      "data-lr-runtime": encodeURIComponent("runtime-b"),
      "data-lr-model": encodeURIComponent("shared-model"),
    };
    const button = {
      disabled: false,
      textContent: "Verify",
      closest: () => row,
      getAttribute: (name: string) => attrs[name] ?? null,
    };

    const pending = ui.verifyLocalRuntime(button);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Verifying...");
    expect(resultEl.style.display).toBe("block");
    expect(resultEl.innerHTML).toContain("five behavioral checks");
    expect(apiPost).toHaveBeenCalledWith("/api/local-runtimes/certify", {
      runtimeId: "runtime-b", model: "shared-model",
    });

    release({
      ok: true,
      status: "verified",
      target: { runtimeId: "runtime-b", model: "shared-model" },
      identityEvidence: "runtime_version_and_model_digest",
      passedCount: 5,
      scenarioCount: 5,
      scenarios: [{ id: "baseline_marker", passed: true, latencyMs: 4, failure: null }],
    });
    await pending;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Verify again");
    expect(resultEl.innerHTML).toContain("Verified");
    expect(resultEl.innerHTML).toContain("Exact target: runtime-b / shared-model");
    expect(resultEl.innerHTML).toContain("declared runtime identity + runtime version + model digest recorded");
    expect(resultEl.innerHTML).toContain("Basic response");
    expect(badge.innerHTML).toContain("Verified");
  });

  it("reuses one pending certification after a rerender replaces the button", async () => {
    let release!: (value: unknown) => void;
    const apiPost = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const { ui } = loadUi({ apiPost });
    const makeButton = () => {
      const result = { style: { display: "none" }, innerHTML: "" };
      const badge = { className: "status-badge", innerHTML: "" };
      const row = { querySelector: (selector: string) => selector.includes("result") ? result : badge };
      return {
        result,
        button: {
          disabled: false, textContent: "Verify", closest: () => row,
          getAttribute: (name: string) => name === "data-lr-runtime"
            ? encodeURIComponent("runtime:shared")
            : name === "data-lr-model" ? encodeURIComponent("model:shared") : null,
        },
      };
    };
    const first = makeButton();
    const firstPending = ui.verifyLocalRuntime(first.button);
    await Promise.resolve();
    await ui.loadLocalRuntimesEditor();
    const replacement = makeButton();
    const replacementPending = ui.verifyLocalRuntime(replacement.button);
    await Promise.resolve();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(replacement.button.disabled).toBe(true);
    expect(replacement.result.innerHTML).toContain("five behavioral checks");

    release({ ok: false, status: "failed", passedCount: 0, scenarioCount: 5, scenarios: [] });
    await Promise.all([firstPending, replacementPending]);
    expect(replacement.button.disabled).toBe(false);
    expect(replacement.result.innerHTML).toContain("Failed");
  });

  it("preserves manual remove rows alongside discovered verification rows", async () => {
    const { ui, list } = loadUi({
      apiJson: async () => ({
        manual: [{ kind: "ollama", baseUrl: "http://127.0.0.1:11434", label: "Desk" }],
        runtimes: [],
      }),
    });
    await ui.loadLocalRuntimesEditor();
    expect(String(list.innerHTML)).toContain("MANUAL ENDPOINTS");
    expect(String(list.innerHTML)).toContain("Desk");
    expect(String(list.innerHTML)).toContain("data-lr-remove");
  });

  it("renders stored installer evidence as advisory without adding actions", async () => {
    const apiJson = vi.fn(async (path: string) => path === "/api/setup/status" ? {
      hardwareProfile: {
        cpu: { model: "Evidence CPU" },
        memory: { totalBytes: 16 * 1024 ** 3 },
        gpu: { status: "unknown", devices: [] },
        ollama: { status: "not-installed", version: null },
        modelAdvisories: [],
      },
    } : { manual: [], runtimes: [] });
    const { ui, list } = loadUi({ apiJson });
    await ui.loadLocalRuntimesEditor();
    expect(apiJson).toHaveBeenCalledWith("/api/setup/status");
    expect(String(list.innerHTML)).toContain("INSTALL-TIME HARDWARE EVIDENCE");
    expect(String(list.innerHTML)).toContain("Evidence CPU");
    expect(String(list.innerHTML)).toContain("advisory only");
    expect(String(list.innerHTML)).not.toContain("data-lr-download");
  });

  it("ignores malformed advisory entries while preserving runtime, manual, and Verify controls", async () => {
    const apiJson = vi.fn(async (path: string) => path === "/api/setup/status" ? {
      hardwareProfile: {
        cpu: { model: "Evidence CPU" }, memory: { totalBytes: null },
        gpu: { status: "unknown", devices: [null] },
        ollama: { status: "unknown", version: null }, modelAdvisories: [null],
      },
    } : {
      manual: [{ kind: "ollama", baseUrl: "http://127.0.0.1:11434", label: "Desk" }],
      runtimes: [{
        id: "ollama@127.0.0.1:11434", kind: "ollama", label: "Ollama",
        endpoint: { baseUrl: "http://127.0.0.1:11434" },
        models: [{ id: "model-a", contextWindow: 8192, tools: true, certification: { status: "unverified" } }],
      }],
    });
    const { ui, list } = loadUi({ apiJson });
    await ui.loadLocalRuntimesEditor();
    expect(String(list.innerHTML)).toContain("GPU unknown");
    expect(String(list.innerHTML)).toContain("model-a");
    expect(String(list.innerHTML)).toContain(">Verify<");
    expect(String(list.innerHTML)).toContain("Desk");
  });

  it("keeps runtime controls visible when setup evidence cannot be loaded", async () => {
    const apiJson = vi.fn(async (path: string) => {
      if (path === "/api/setup/status") throw new Error("offline");
      return {
        manual: [],
        runtimes: [{
          id: "runtime-a", kind: "ollama", label: "Ollama",
          endpoint: { baseUrl: "http://127.0.0.1:11434" },
          models: [{ id: "model-a", contextWindow: null, tools: null, certification: { status: "unverified" } }],
        }],
      };
    });
    const { ui, list } = loadUi({ apiJson });
    await ui.loadLocalRuntimesEditor();
    expect(String(list.innerHTML)).toContain("No installer hardware evidence is available");
    expect(String(list.innerHTML)).toContain("model-a");
    expect(String(list.innerHTML)).toContain(">Verify<");
  });
});

describe("local-runtime settings context display", () => {
  const gpu = { name: "NVIDIA GeForce RTX 5090", totalBytes: 32_607 * 1024 * 1024, source: "measured" };
  async function render(contextSizing: unknown): Promise<string> {
    const { ui, list } = loadUi({
      apiJson: async (path: string) => path === "/api/local-runtimes" ? {
        manual: [],
        runtimes: [{
          id: "ollama@127.0.0.1:11434", kind: "ollama", label: "Ollama",
          endpoint: { baseUrl: "http://127.0.0.1:11434" },
          models: [{ id: "qwen3.6:27b", contextWindow: 65_536, tools: true, certification: { status: "unverified" }, contextSizing }],
        }],
      } : { hardwareProfile: null },
    });
    await ui.loadLocalRuntimesEditor();
    return String(list.innerHTML);
  }

  it("shows the size LAX chose and the GPU it fits, with no control to change it", async () => {
    const html = await render({ tokens: 172_032, decidedTokens: 172_032, reason: "fits_gpu", verification: "verified", gpu });
    expect(html).toContain("168k context, fits your NVIDIA GeForce RTX 5090 (32 GB)");
    expect(html).not.toMatch(/<input|<select|num_ctx/);
  });

  it("says when contention has it running smaller for now", async () => {
    const html = await render({ tokens: 139_264, decidedTokens: 172_032, reason: "fits_gpu", verification: "verified", gpu });
    expect(html).toContain("136k context, fits your NVIDIA GeForce RTX 5090 (32 GB), reduced while other models use the GPU");
  });

  it("says when part of the model runs from system memory", async () => {
    expect(await render({ tokens: 253_952, decidedTokens: 253_952, reason: "sized_with_ram", verification: "pending", gpu }))
      .toContain("248k context, sized to your NVIDIA GeForce RTX 5090 (32 GB) and system memory (part of the model runs from RAM)");
    expect(await render({ tokens: 65_536, decidedTokens: 65_536, reason: "sized_with_ram", verification: "pending", gpu: null }))
      .toContain("64k context, sized to system memory (part of the model runs from RAM)");
  });

  it("says why it stayed at the runtime default", async () => {
    expect(await render({ tokens: null, decidedTokens: null, reason: "gpu_unknown", verification: "pending", gpu: null }))
      .toContain("runtime default context: this machine&#39;s GPU memory is unknown");
  });

  it("falls back to the discovered window before any decision", async () => {
    expect(await render(null)).toContain("65,536 ctx");
  });
});
