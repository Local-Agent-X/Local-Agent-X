// Every gate that asks from inside a tool, driven the way the pipeline drives
// it (run-sandboxed.ts), in a run with nobody watching: the inbox item keeps
// which reasons the gate gave, says a floor's sentence, and its Approve runs
// the call only when it was given to those reasons. A new gate that marks its
// refusal `needsUser` fails here until it has a row.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const seam = vi.hoisted(() => ({ manager: {} as Record<string, unknown>, filled: 0, sites: [] as string[] }));
// Which needsUser() each drive reached, as "file:line" of the call.
vi.mock("../tools/result-helpers.js", async (original) => {
  const actual = await original<typeof import("../tools/result-helpers.js")>();
  return { ...actual, needsUser: (...args: Parameters<typeof actual.needsUser>) => {
    const caller = new Error().stack!.split("\n").find((line) => /[\\/]src[\\/]/.test(line) && !line.includes("in-tool-gates-park"));
    const at = caller && /[\\/]src[\\/](.+?\.ts)[^:]*:(\d+):\d+/.exec(caller);
    if (at) seam.sites.push(`${at[1].replace(/\\/g, "/")}:${at[2]}`);
    return actual.needsUser(...args);
  } };
});
vi.mock("../browser/index.js", () => ({
  getBrowserManager: () => seam.manager,
  getSecretBrowserOps: () => ({
    currentOrigin: async () => "https://elsewhere.example", describeElement: async () => ({ found: true, tag: "input", type: "password", autocomplete: "current-password" }),
    readValue: async () => null, fillValue: async () => { seam.filled++; return { kind: "landed" }; }, pressEnter: async () => undefined,
    visibleValues: async () => [], heldSecrets: async () => [], markRef: async (id: number) => `#r${id}`,
  }),
  closeBrowser: vi.fn(), resetWedgedBrowser: vi.fn(async () => "recovered"),
  withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  BrowserWedgeError: class extends Error {},
}));

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-in-tool-gates-"));

const { createBrowserTools } = await import("../tools/browser-tools/index.js");
const { _resetPurchaseGuardForTest, noteOrderClick } = await import("../tools/browser-tools/purchase-guard.js");
const { createBrowserSecretFillTool } = await import("../browser/secret-fill.js");
const { createAgentNewTool, setStandingChatSaver } = await import("../agents/personal-new-tool.js");
const { createAgentChangeTool } = await import("../agents/personal-change-tool.js");
const { createPersonalAgent } = await import("../agents/personal.js");
const { CronService } = await import("../cron/cron-service.js");
const { SecretsStore } = await import("../secrets.js");
const { runSandboxedPhase } = await import("./run-sandboxed.js");
const { getApprovalManager } = await import("../approval-manager.js");
const { inboxStore } = await import("../inbox/index.js");
const { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } = await import("../session/agent-binding.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { FLOOR_LINES, isFloor, yesTo } = await import("./owner-yes.js");
const { needsUser, blocked, ok } = await import("../tools/result-helpers.js");
const { ownerYes } = await import("./owner-yes.test-helper.js");
type AskRecord = import("./owner-yes.js").AskRecord;
type ToolDefinition = import("../types.js").ToolDefinition;
type ToolCallContext = import("./context.js").ToolCallContext;

const dir = process.env.LAX_DATA_DIR!;
const RUN = "agent-run-gates";
const JOB = "cron-gates-1700000000000";
const store = new SecretsStore(dir);
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-in-tool-cron-")));
const browser = createBrowserTools(() => JOB)[0];
const clicked = vi.fn(async () => "Clicked");

/** The page the next browser call finds. */
function onPage(url: string, name: string, extra: Record<string, unknown> = {}): void {
  for (const key of Object.keys(seam.manager)) delete seam.manager[key];
  Object.assign(seam.manager, {
    getCurrentUrl: () => url, click: clicked, clickByRef: clicked, fingerprint: async () => `fp-${Math.random()}`,
    observe: async () => ({ title: name.startsWith("Verify") ? "Just a moment..." : "A page", url, currentRefs: [{ id: 1, role: name.startsWith("Verify") ? "checkbox" : "button", name }], crossOriginIframes: [] }), ...extra,
  });
}

interface Row {
  gate: string;
  tool: () => ToolDefinition;
  args: Record<string, unknown>;
  session?: string;
  set?: () => void;
  asks: AskRecord[];
  /** The call went through. Absent for a gate a yes does not open by itself. */
  ran?: () => boolean;
}
const click = { action: "click", ref: 1 };
const shot = () => clicked.mock.calls.length > 0;
let released = false;

const ROWS: Row[] = [
  { gate: "an order", tool: () => browser, args: click, set: () => onPage("https://www.amazon.com/checkout", "Place your order"), asks: [{ kind: "money" }], ran: shot },
  {
    gate: "a second order", tool: () => browser, args: click, asks: [{ kind: "money" }, { kind: "repeat-order" }], ran: shot,
    set: () => { onPage("https://www.amazon.com/checkout", "Place your order"); noteOrderClick(ok("Clicked"), { kind: "order", site: "amazon.com", label: "Place your order" }); },
  },
  { gate: "a personal agent's send", tool: () => browser, args: click, session: RUN, set: () => onPage("https://mail.google.com/mail", "Send"), asks: [{ kind: "profile", risk: "external-comms" }], ran: shot },
  { gate: "a personal agent's payment", tool: () => browser, args: click, session: RUN, set: () => onPage("https://shop.example/cart", "Pay now"), asks: [{ kind: "money" }], ran: shot },
  { gate: "a CAPTCHA", tool: () => browser, args: click, set: () => onPage("https://dash.cloudflare.com/", "Verify you are human"), asks: [{ kind: "human-check" }] },
  { gate: "a bank's page", tool: () => browser, args: click, set: () => onPage("https://www.chase.com/transfer", "Next"), asks: [{ kind: "money", risk: "money" }], ran: shot },
  { gate: "a password manager's page read", tool: () => browser, args: { action: "read_console" }, set: () => onPage("https://vault.bitwarden.com/passwords", "Item", { readConsole: async () => { await clicked(); return "line"; } }), asks: [{ kind: "tool-card" }], ran: shot },
  {
    gate: "a download let out", tool: () => browser, args: { action: "release_download", download_id: "d1" }, asks: [{ kind: "tool-card" }], ran: () => released,
    set: () => onPage("https://example.com/files", "File", { getDownloadApproval: () => ({ id: "d1", digest: "sha256:a" }), releaseDownload: async () => { released = true; return { message: "released", path: "C:/d1" }; } }),
  },
  { gate: "a stored secret's first use", tool: () => createBrowserSecretFillTool(store, () => JOB), args: { name: "SHOP_LOGIN", selector: "#pw" }, set: () => onPage("https://elsewhere.example/", "Log in"), asks: [{ kind: "vault-secret" }], ran: () => seam.filled > 0 },
  { gate: "a new agent", tool: () => createAgentNewTool(cron, async () => []), args: { name: "Rita", job: "Write up results.", capabilities: ["files-write"] }, session: "chat-main", asks: [{ kind: "tool-card" }] },
  { gate: "a changed agent", tool: () => createAgentChangeTool(cron), args: { agent: "Invo", add_capabilities: ["office"] }, session: "chat-main", asks: [{ kind: "tool-card" }] },
];

const parked = () => inboxStore().list().filter((i) => i.kind === "approval" && !i.resolvedAt);

async function drive(row: Row, given?: ReturnType<typeof ownerYes>): Promise<ToolCallContext> {
  const tool = row.tool();
  const sessionId = row.session ?? JOB;
  const id = `tc-${Math.random().toString(36).slice(2)}`;
  if (given) getApprovalManager().callGrants.grant(sessionId, tool.name, row.args, given);
  const ctx = {
    tc: { id, name: tool.name, arguments: JSON.stringify(row.args) }, tool,
    args: { ...row.args, _sessionId: sessionId, _toolCallId: id, _callContext: "cron" },
    sessionId, callContext: "cron", approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  return ctx;
}

beforeAll(() => {
  cron.updateSettings({ enabled: false });
  setStandingChatSaver(async () => {});
  store.set("SHOP_LOGIN", "shop-login-value-0123456789", { service: "Shop" });
  const bindings = createAgentBindingStore(join(dir, "bindings.json"));
  bindings.setRun(RUN, "tpl-steve", "job-0000aaaa");
  _setAgentBindingsForTest(bindings);
  setBoundAgentSource({
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => false,
  });
  createPersonalAgent({ name: "Invo", job: "Enter invoices.", chatId: "chat-invo" });
});
afterAll(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { clicked.mockClear(); released = false; seam.filled = 0; _resetPurchaseGuardForTest(); setSessionProfile(JOB, "Normal"); });
afterEach(() => { for (const item of inboxStore().list()) inboxStore().dismiss(item.id); clearSessionProfile(JOB); });

describe.each(ROWS)("$gate, with nobody watching", (row) => {
  it("parks the call with the gate's own reasons, each floor's sentence in the item", async () => {
    row.set?.();
    const ctx = await drive(row);
    expect(row.ran?.() ?? false).toBe(false);
    const [item, ...more] = parked();
    expect(more).toEqual([]);
    expect(item, String(ctx.result?.content)).toBeDefined();
    expect(item.deferredCall!.asks).toEqual(row.asks);
    for (const { kind } of row.asks) if (isFloor(kind)) expect(item.body).toContain(FLOOR_LINES[kind]);
    expect(ctx.result?.metadata).toMatchObject({ deferredTo: item.id });
  });

  if (row.ran) it("a yes to those reasons runs it; one that lacks any of them asks again, with what was already answered", async () => {
    for (const missing of row.asks) {
      row.set?.();
      const kinds = ["tool-card", "vault-secret", "planted-text", "money", "repeat-order", "human-check"] as const;
      await drive(row, ownerYes(kinds.filter((kind) => kind !== missing.kind)));
      expect(row.ran!(), `without ${missing.kind}`).toBe(false);
      const [again] = parked();
      expect(again.deferredCall!.asks).toEqual(expect.arrayContaining([...row.asks, { kind: "planted-text" }]));
      inboxStore().dismiss(again.id);
    }
    row.set?.();
    await drive(row, ownerYes(row.asks));
    expect(row.ran!()).toBe(true);
    expect(parked()).toEqual([]);
  });

  it("a yes to a text that left a floor out does not count for it", async () => {
    const floors = row.asks.filter(({ kind }) => isFloor(kind));
    if (floors.length === 0) return;
    row.set?.();
    await drive(row, yesTo({ id: "g", call: "x", asks: row.asks }, "Approve this click."));
    expect(row.ran?.() ?? false).toBe(false);
    expect(parked()).toHaveLength(1);
  });
});

describe("a CAPTCHA's yes", () => {
  it("does not place the order behind it once the check is gone", async () => {
    onPage("https://www.amazon.com/checkout", "Place your order");
    await drive(ROWS[0], ownerYes(["human-check"]));
    expect(clicked).not.toHaveBeenCalled();
    expect(parked()[0].deferredCall!.asks).toEqual(expect.arrayContaining([{ kind: "money" }]));
  });
});

describe("any other tool that marks its refusal", () => {
  const tool = { name: "browser", execute: async () => needsUser(blocked("BLOCKED: needs a person.", { layer: "unknown", recovery: "None." }), "It needs you.", [{ kind: "secret-out" }, { kind: "tool-card" }]) } as unknown as ToolDefinition;
  it("parks with the reasons it gave", async () => {
    await drive({ gate: "stub", tool: () => tool, args: { action: "x" }, asks: [] });
    expect(parked()[0].deferredCall!.asks).toEqual([{ kind: "secret-out" }, { kind: "tool-card" }]);
    expect(parked()[0].body).toContain(FLOOR_LINES["secret-out"]);
  });
});

it("every place a gate marks a refusal is reached by a row here", async () => {
  const src = join(import.meta.dirname, "..");
  const sites = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.includes(".test"))
    .flatMap((f) => readFileSync(join(src, f), "utf8").split("\n").flatMap((line, i) => (/^(?!\s*(\/\/|\*)).*\bneedsUser\(/.test(line) && !/function needsUser\(/.test(line) ? [`${f.replace(/\\/g, "/")}:${i + 1}`] : [])));
  expect(sites.length).toBeGreaterThan(7);
  seam.sites = [];
  for (const row of ROWS) {
    const before = seam.sites.length;
    row.set?.();
    await drive(row);
    expect(new Set(seam.sites.slice(before)).size, row.gate).toBe(1);
    _resetPurchaseGuardForTest();
  }
  expect([...new Set(seam.sites)].sort()).toEqual(sites.sort());
});
