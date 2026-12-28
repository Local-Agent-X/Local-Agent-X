import { ownerYes } from "../tool-execution/owner-yes.test-helper.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The security property under test:
//   The plaintext secret value MUST NEVER appear in:
//     - the tool's returned content (success OR error)
//     - any audit log call (mocked via the logger module)
//     - any error message
//
// Plus the readback policy:
//   - matching length / matching value          → ok (no skip note)
//   - empty + type=password                     → ok with skip note
//   - empty + type=hidden                       → ok with skip note
//   - empty + non-masked + length mismatch path → err with length-mismatch
//                                                  (secret value NEVER in msg)

// ───────────────────────── module mocks ─────────────────────────
// Captures every audit log call so we can assert the secret never appears.
// vi.mock factories are hoisted above imports, so the captured state must
// also be hoisted with vi.hoisted() to be in scope at factory eval time.
const { auditCalls, loggerMock, redactedRegistrations, redactedSources } = vi.hoisted(() => {
  const auditCalls: string[] = [];
  const redactedRegistrations: string[] = [];
  const redactedSources: string[] = [];
  const loggerMock = {
    warn: (line: string) => { auditCalls.push(line); },
    info: (line: string) => { auditCalls.push(line); },
    error: (line: string) => { auditCalls.push(line); },
    debug: (line: string) => { auditCalls.push(line); },
  };
  return { auditCalls, loggerMock, redactedRegistrations, redactedSources };
});

vi.mock("../logger.js", () => ({
  createLogger: () => loggerMock,
}));

// Browser barrel: control the page access the tool gets, and bypass the mutex.
// The tool now drives SecretBrowserOps, which both backends implement — so this
// fake stands in for either one, and every assertion below holds on both.
let currentOps: SecretBrowserOps;
let elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
let holdsEmail = false;
let pageOrigin = "https://example.com";
// What the vault's ladder (SecretsStore.destinationDecision) answers.
let ladder: DestinationDecision = "approved";

vi.mock("./index.js", () => ({
  getSecretBrowserOps: () => currentOps,
  withBrowserLock: async <T>(_sid: string, fn: () => Promise<T>) => fn(),
}));

// The in-chat approval card: answered by the test.
const { approvals } = vi.hoisted(() => ({ approvals: { answer: true, asked: [] as Array<{ context: string }> } }));
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (opts: { context: string }) => {
      approvals.asked.push(opts);
      return approvals.answer ? { approved: true } : { approved: false, reason: "declined" };
    },
  }),
}));

// Capture redaction registrations (and assert secret IS handed to the redactor —
// that's the GOOD path; redaction registry is internal and never leaks). The
// fill registers under its vault entry's source, so deleting the entry
// withdraws the value it filled too.
vi.mock("../security/secrets/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../security/secrets/index.js")>()),
  registerRedactedSecretValue: (v: string, source?: string) => {
    redactedRegistrations.push(v);
    if (source) redactedSources.push(source);
  },
}));

// The vault's pre-bless rung reads the op store; no operation is running here.
// What the look before an Enter finds on the page.
const { viewFacts } = vi.hoisted(() => ({ viewFacts: { now: {} as Record<string, unknown> } }));
vi.mock("./isolated-read.js", async (importOriginal) => ({ ...await importOriginal<object>(), readView: async () => asPressFacts(viewFacts.now) }));
vi.mock("../ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => new Set<string>() }));

// ───────────────────────── imports after mocks ─────────────────────────
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserSecretFillTool } from "./secret-fill.js";
import { SecretsStore as RealSecretsStore } from "../secrets.js";
import { guardViewPress } from "./press-guard.js";
import { asPressFacts } from "./payment-page.js";
import { EMULATION_PRESETS, setSessionEmulation, _resetSessionEmulationForTest } from "./emulation.js";
import type { DestinationDecision, SecretsStore } from "../secrets.js";
import type { SecretBrowserOps, SecretFillOutcome } from "./secret-ops.js";

const ORIGIN = "https://example.com";
const SECRET_NAME = "GH_TOKEN";
const SECRET_VALUE = "super-secret-token-zzzZZZ-1234567890";

function buildOps(opts: {
  outcome: SecretFillOutcome;
  fillThrows?: boolean;
}): SecretBrowserOps {
  return {
    currentOrigin: async () => pageOrigin,
    describeElement: async () => ({ ...elementDescriptor }),
    readValue: async () => null,
    fillValue: async () => {
      if (opts.fillThrows) throw new Error("fill failed");
      return opts.outcome;
    },
    pressEnter: async () => undefined,
    visibleValues: async () => [],
    heldSecrets: async () => [],
    markRef: async (id: number) => `[data-lax-ref="${id}"]`,
  };
}

function buildStore(): SecretsStore {
  return {
    getMeta: vi.fn(() => ({
      name: SECRET_NAME,
      origin: ORIGIN,
      createdBySession: "test-session",
      addedAt: 0,
      updatedAt: 0,
    })),
    get: vi.fn(() => SECRET_VALUE),
    destinationDecision: vi.fn(() => ladder),
    approveDestination: vi.fn(() => true),
    holdsEmailAddress: vi.fn(() => holdsEmail),
  } as unknown as SecretsStore;
}

function assertNoSecretLeak(haystacks: Array<string | undefined>): void {
  for (const h of haystacks) {
    if (!h) continue;
    expect(h).not.toContain(SECRET_VALUE);
    // Also guard against accidental prefix/suffix leakage.
    expect(h).not.toContain(SECRET_VALUE.slice(0, 8));
    expect(h).not.toContain(SECRET_VALUE.slice(-8));
  }
}

beforeEach(() => {
  auditCalls.length = 0;
  redactedRegistrations.length = 0;
  redactedSources.length = 0;
  elementDescriptor ={ found: true, tag: "input", type: "password", autocomplete: "current-password" };
  holdsEmail = false;
  pageOrigin = ORIGIN;
  ladder = "approved";
  approvals.answer = true;
  approvals.asked.length = 0;
  vi.clearAllMocks();
});

describe("browser_fill_from_secret — readback never leaks the secret", () => {
  it("landed → ok, no secret in message or logs", async () => {
    elementDescriptor = { found: true, tag: "input", type: "text", autocomplete: "username" };
    currentOps = buildOps({ outcome: { kind: "landed" } });

    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
    const result = await tool.execute({ name: SECRET_NAME, selector: "#user" });

    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("Filled");
    expect(result.content).toContain(`Length: ${SECRET_VALUE.length} chars`);
    expect(result.content).not.toContain("verification skipped");

    // Critical: the value is not echoed back to the model.
    assertNoSecretLeak([result.content, ...auditCalls]);

    // Sanity: the value WAS registered with the redactor on success, under
    // the vault entry it came from.
    expect(redactedRegistrations).toContain(SECRET_VALUE);
    expect(redactedSources).toEqual([`vault:${SECRET_NAME}`]);
  });

  it("mismatch → err, NO secret in message or logs", async () => {
    elementDescriptor = { found: true, tag: "input", type: "text", autocomplete: "username" };
    currentOps = buildOps({ outcome: { kind: "mismatch" } });

    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
    const result = await tool.execute({ name: SECRET_NAME, selector: "#user" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Secret fill did not land/);
    expect(result.content).toMatch(/value mismatch/);
    assertNoSecretLeak([result.content, ...auditCalls]);

    // The mismatch event SHOULD have been audited (so we can spot leaks-from-the-page).
    const mismatchLogged = auditCalls.some((l) => l.includes("fill_mismatch"));
    expect(mismatchLogged).toBe(true);
  });

  it("masked-unverifiable → ok with skip note", async () => {
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    currentOps = buildOps({ outcome: { kind: "masked-unverifiable" } });

    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
    const result = await tool.execute({ name: SECRET_NAME, selector: "#pw" });

    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("verification skipped: masked input");
    assertNoSecretLeak([result.content, ...auditCalls]);
  });

  it("not-found / not-fillable → err naming the shape, not the value", async () => {
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    for (const kind of ["not-found", "not-fillable"] as const) {
      auditCalls.length = 0;
      currentOps = buildOps({ outcome: { kind } });
      const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
      const result = await tool.execute({ name: SECRET_NAME, selector: "#pw" });
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/Fill failed/);
      assertNoSecretLeak([result.content, ...auditCalls]);
    }
  });

  it("origin-changed → refused, audited, nothing claimed as filled", async () => {
    // The page navigated away from the approved origin while the user was
    // answering; the in-page check withheld the write.
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    currentOps = buildOps({ outcome: { kind: "origin-changed" } });

    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
    const result = await tool.execute({ name: SECRET_NAME, selector: "#pw" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Fill refused: the page left https:\/\/example\.com/);
    expect(auditCalls.some((l) => l.includes("fill_denied") && l.includes("origin_changed"))).toBe(true);
    assertNoSecretLeak([result.content, ...auditCalls]);
  });

  it("hands the page the origin the fill was approved for", async () => {
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    const seen: string[] = [];
    currentOps = { ...buildOps({ outcome: { kind: "landed" } }), fillValue: async (_s, _v, origin) => { seen.push(origin); return { kind: "landed" }; } };

    await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#pw" });
    expect(seen).toEqual([ORIGIN]);
  });

  it("registers the value with the redactor BEFORE the write, so a failed fill cannot echo it", async () => {
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    let registeredAtWrite = false;
    currentOps = { ...buildOps({ outcome: { kind: "landed" } }), fillValue: async () => { registeredAtWrite = redactedRegistrations.includes(SECRET_VALUE); throw new Error("fill failed"); } };

    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#pw" });
    expect(result.isError).toBe(true);
    expect(registeredAtWrite).toBe(true);
    expect(redactedSources).toEqual([`vault:${SECRET_NAME}`]);
  });

  it("a throwing fill reports failure and does not leak", async () => {
    // The write and its verification are one in-page step now, so a throw means
    // the outcome is genuinely unknown — report failure rather than the old
    // "readback failed but we'll call it a success" note, which guessed.
    elementDescriptor = { found: true, tag: "input", type: "password", autocomplete: "current-password" };
    currentOps = buildOps({ outcome: { kind: "landed" }, fillThrows: true });

    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");
    const result = await tool.execute({ name: SECRET_NAME, selector: "#pw" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Fill failed/);
    assertNoSecretLeak([result.content, ...auditCalls]);
  });
});

// This tool reaches the page through getSecretBrowserOps, which follows the
// emulation override — so while a profile is installed the credential goes into
// the PRIVATE emulated context, not the user's logged-in view. It does not go
// through the browser dispatcher, so it carried none of the standing notice the
// dispatcher applies, and its own result said only "Filled … on <origin>".
describe("browser_fill_from_secret — the standing emulation notice", () => {
  beforeEach(() => { _resetSessionEmulationForTest(); });

  it("labels the result while the session is emulating — success AND refusal", async () => {
    setSessionEmulation("test-session", EMULATION_PRESETS.iphone);
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");

    const okResult = await tool.execute({ name: SECRET_NAME, selector: "#pw" });
    expect(okResult.isError).not.toBe(true);
    expect(okResult.content).toContain("[emulating]");
    expect(okResult.content).toContain("not the browser window the user is looking at");
    expect(okResult.content).toContain("Filled");
    assertNoSecretLeak([okResult.content, ...auditCalls]);

    elementDescriptor = { found: false, tag: "", type: "", autocomplete: "" };
    const errResult = await tool.execute({ name: SECRET_NAME, selector: "#pw" });
    expect(errResult.isError).toBe(true);
    expect(errResult.content).toContain("[emulating]");
  });

  it("says nothing when the session is not emulating", async () => {
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const tool = createBrowserSecretFillTool(buildStore(), () => "test-session");

    const result = await tool.execute({ name: SECRET_NAME, selector: "#pw" });

    expect(result.content).not.toContain("[emulating]");
  });
});

// Twilio's sign-in page marks its email box with nothing (type=text, no
// autocomplete). A stored login EMAIL is an account name, so it may go there;
// anything else in the vault still only goes into a credential field.
describe("browser_fill_from_secret — a login email into an unmarked box", () => {
  const unmarked = { found: true, tag: "input", type: "text", autocomplete: "" };

  it("fills a stored email address into a plain text box on its site", async () => {
    elementDescriptor = { ...unmarked };
    holdsEmail = true;
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#email" });
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("Filled");
  });

  it("still refuses any other secret there", async () => {
    elementDescriptor = { ...unmarked };
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#email" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Refused to fill");
    assertNoSecretLeak([result.content, ...auditCalls]);
  });

  it("does not stretch to boxes that are not for an address", async () => {
    holdsEmail = true;
    currentOps = buildOps({ outcome: { kind: "landed" } });
    for (const el of [{ ...unmarked, type: "search" }, { ...unmarked, tag: "textarea", type: "" }]) {
      elementDescriptor = el;
      const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#q" });
      expect(result.isError, `${el.tag}[type=${el.type}]`).toBe(true);
    }
  });
});

// Twilio signs in at login.twilio.com for a login saved on www.twilio.com. A
// sibling origin of the same site is filled once the user approves it in the
// chat; another site never is, and nothing is filled silently. The ladder is
// the vault's (SecretsStore.destinationDecision, ADR 0005) and the card is the
// shared one (secret-destination-gate.ts).
describe("browser_fill_from_secret — where a login may be filled", () => {
  const emit = () => undefined;
  const fill = (store = buildStore()) =>
    createBrowserSecretFillTool(store, () => "other-session").execute({ name: SECRET_NAME, selector: "#pw", _onEvent: emit });

  it("asks the user, in the chat, before the first fill on another page of the same site", async () => {
    pageOrigin = "https://login.example.com";
    ladder = "ask";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const store = buildStore();
    const result = await fill(store);
    expect(result.isError).not.toBe(true);
    expect(approvals.asked).toHaveLength(1);
    expect(approvals.asked[0].context).toContain("saved for https://example.com");
    expect(store.destinationDecision).toHaveBeenCalledWith(SECRET_NAME, "https://login.example.com", { sessionId: "other-session", exactOrigin: true });
    expect(store.approveDestination).toHaveBeenCalledWith(SECRET_NAME, "https://login.example.com");
    assertNoSecretLeak([result.content, approvals.asked[0].context, ...auditCalls]);
  });

  // The vault's own ladder, not a stub: an API send may go to a host under the
  // saved origin, a password is still asked about there (look-alike pages).
  it("a page under the saved origin is not the saved origin: the fill asks, though an API send would not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-fill-under-"));
    try {
      const store = new RealSecretsStore(dir);
      store.set(SECRET_NAME, SECRET_VALUE, { url: "https://example.com/login" });
      expect(store.destinationDecision(SECRET_NAME, "https://login.example.com")).toBe("origin");
      redactedRegistrations.length = 0; // the vault's own save registers it; the fill is what is under test
      pageOrigin = "https://login.example.com";
      approvals.answer = false;
      currentOps = buildOps({ outcome: { kind: "landed" } });
      const result = await fill(store);
      expect(approvals.asked).toHaveLength(1);
      expect(result.status).toBe("declined");
      expect(redactedRegistrations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fills nothing when the user says no", async () => {
    pageOrigin = "https://login.example.com";
    ladder = "ask";
    approvals.answer = false;
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await fill();
    expect(result.status).toBe("declined");
    expect(redactedRegistrations).toEqual([]);
  });

  it("never fills another site, and does not ask", async () => {
    pageOrigin = "https://example-login.attacker.test";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await fill();
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Cross-origin fill blocked");
    expect(approvals.asked).toHaveLength(0);
  });

  it("fills on the secret's own recorded origin without asking", async () => {
    ladder = "origin";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await fill();
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("the site this secret was saved for");
    expect(approvals.asked).toHaveLength(0);
  });

  it("a sibling page is never filled silently: this session's capture or a pre-bless still asks there", async () => {
    pageOrigin = "https://login.example.com";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    for (const rung of ["session", "pre_bless"] as const) {
      approvals.asked.length = 0;
      ladder = rung;
      const result = await fill();
      expect(result.isError, rung).not.toBe(true);
      expect(approvals.asked, rung).toHaveLength(1);
    }
  });

  it("without a way to ask, the refusal says where the user approves it", async () => {
    pageOrigin = "https://login.example.com";
    ladder = "ask";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "other-session").execute({ name: SECRET_NAME, selector: "#pw" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("First-use approval required");
    expect(result.metadata?.recovery).toContain("Settings → Secrets");
    expect(approvals.asked).toHaveLength(0);
  });

  // A scheduled job's login: nobody is watching, so the first-use ask becomes
  // a needs-you refusal the dispatch pipeline parks in the user's inbox.
  it("in an unattended run the refusal is marked for the user's inbox, and no card is raised", async () => {
    pageOrigin = "https://login.example.com";
    ladder = "ask";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "cron-login-1").execute({ name: SECRET_NAME, selector: "#pw", _onEvent: () => {}, _callContext: "cron" });
    expect(result.isError).toBe(true);
    expect(String(result.metadata?.needsUser)).toContain(`Fill ${SECRET_NAME} into the form on https://login.example.com`);
    expect(approvals.asked).toHaveLength(0);
    assertNoSecretLeak([result.content, String(result.metadata?.needsUser), ...auditCalls]);
  });

  it("the user's yes from the inbox fills once, raises no card and persists nothing for the origin", async () => {
    pageOrigin = "https://login.example.com";
    ladder = "ask";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const store = buildStore();
    const result = await createBrowserSecretFillTool(store, () => "cron-login-1").execute({ name: SECRET_NAME, selector: "#pw", _onEvent: () => {}, _callContext: "cron", _userGrant: ownerYes(["vault-secret"]) });
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("from their inbox, for this fill only");
    expect(approvals.asked).toHaveLength(0);
    expect(store.approveDestination).not.toHaveBeenCalled();
    assertNoSecretLeak([result.content, ...auditCalls]);
  });
});

// A password typed into Settings → Secrets is saved under a name and a service
// ("Discord"), with no site. The fill used to refuse it outright, sending the
// user to a login-URL field Settings did not have, so it could never be used.
// It asks now, on the card that names the page, and the user's yes ties the
// secret to that site for good.
describe("browser_fill_from_secret — a password saved with no site", () => {
  const DISCORD = "https://discord.com";
  let dir: string;
  let store: RealSecretsStore;
  const fill = (args: Record<string, unknown> = {}) =>
    createBrowserSecretFillTool(store, () => "chat-1").execute({ name: SECRET_NAME, selector: "#pw", _onEvent: () => undefined, ...args });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-fill-nosite-"));
    store = new RealSecretsStore(dir);
    store.set(SECRET_NAME, SECRET_VALUE, { service: "Discord" });
    redactedRegistrations.length = 0;
    pageOrigin = DISCORD;
    currentOps = buildOps({ outcome: { kind: "landed" } });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("asks on the card naming the page, and a yes fills it and ties it to that site", async () => {
    const result = await fill();
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("Filled");
    expect(approvals.asked).toHaveLength(1);
    expect(approvals.asked[0].context).toContain(`Fill ${SECRET_NAME} into the form on ${DISCORD}`);
    expect(approvals.asked[0].context).toContain("ties it to this site");
    expect(store.getMeta(SECRET_NAME)?.origin).toBe(DISCORD);
    assertNoSecretLeak([result.content, approvals.asked[0].context, ...auditCalls]);
  });

  it("once tied, it fills there without asking and is never filled on another site", async () => {
    await fill();
    approvals.asked.length = 0;
    expect((await fill()).isError).not.toBe(true);
    expect(approvals.asked).toHaveLength(0);

    pageOrigin = "https://discord-login.attacker.test";
    const elsewhere = await fill();
    expect(elsewhere.content).toContain("Cross-origin fill blocked");
    expect(approvals.asked).toHaveLength(0);
  });

  it("a no fills nothing and ties it to nothing", async () => {
    approvals.answer = false;
    const result = await fill();
    expect(result.status).toBe("declined");
    expect(redactedRegistrations).toEqual([]);
    expect(store.getMeta(SECRET_NAME)?.origin).toBeUndefined();
  });

  it("a one-off yes from the inbox fills once and ties it to nothing", async () => {
    const result = await fill({ _callContext: "cron", _userGrant: ownerYes(["vault-secret"]) });
    expect(result.isError).not.toBe(true);
    expect(approvals.asked).toHaveLength(0);
    expect(store.getMeta(SECRET_NAME)?.origin).toBeUndefined();
  });

  it("an email address saved with no site is asked about too", async () => {
    store.set(SECRET_NAME, "friend@example.com", { service: "Discord" });
    elementDescriptor = { found: true, tag: "input", type: "email", autocomplete: "email" };
    expect((await fill({ selector: "#email" })).isError).not.toBe(true);
    expect(approvals.asked).toHaveLength(1);
  });
});

describe("browser_fill_from_secret — by snapshot ref", () => {
  it("fills through the ref the backend's registry resolves", async () => {
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, ref: 64 });
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("Filled");
  });

  it("says the ref is gone, instead of 'element not found' for a selector no page has", async () => {
    currentOps = { ...buildOps({ outcome: { kind: "landed" } }), markRef: async () => null };
    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, ref: 64 });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Ref [64] is not on the page any more");
  });
});

// Twilio asked the user to approve filling their own email address. An email
// is an account name, not a credential: it needs no approval, but it still
// goes only to its own site.
describe("browser_fill_from_secret — a login email needs no approval", () => {
  it("fills an email address on its site without asking", async () => {
    holdsEmail = true;
    ladder = "ask";
    elementDescriptor = { found: true, tag: "input", type: "text", autocomplete: "" };
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "other-session").execute({ name: SECRET_NAME, selector: "#email", _onEvent: () => undefined });
    expect(result.isError).not.toBe(true);
    expect(approvals.asked).toHaveLength(0);
  });

  it("still never fills it on another site", async () => {
    holdsEmail = true;
    pageOrigin = "https://twilio-login.attacker.test";
    currentOps = buildOps({ outcome: { kind: "landed" } });
    const result = await createBrowserSecretFillTool(buildStore(), () => "other-session").execute({ name: SECRET_NAME, selector: "#email" });
    expect(result.content).toContain("Cross-origin fill blocked");
  });
});

describe("browser_fill_from_secret — press_enter", () => {
  /** A backend whose Enter is judged on a page with these facts, as both real ones are. */
  async function fillAndEnter(facts: { url: string; card: { field: boolean } }) {
    const pressed: string[] = [];
    currentOps = {
      ...buildOps({ outcome: { kind: "landed" } }),
      pressEnter: async () => {
        viewFacts.now = { frames: [], pressedFrame: "", formTo: "", inert: false, wallet: false, label: "Continue", tag: "INPUT", ident: "", ...facts };
        await guardViewPress("view-1", "");
        pressed.push("Enter");
      },
    };
    const result = await createBrowserSecretFillTool(buildStore(), () => "test-session").execute({ name: SECRET_NAME, selector: "#pw", press_enter: true });
    return { pressed, result };
  }

  it("presses it on an ordinary page", async () => {
    const { pressed, result } = await fillAndEnter({ url: ORIGIN, card: { field: false } });
    expect(pressed).toEqual(["Enter"]);
    expect(result.content).toContain("Pressed Enter after fill.");
  });

  it("on a page that takes cards, fills and leaves the press to the tool that asks", async () => {
    const { pressed, result } = await fillAndEnter({ url: `${ORIGIN}/pay`, card: { field: true } });
    expect(pressed).toEqual([]);
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("Enter was NOT pressed");
    expect(auditCalls.join(" ")).toContain('"pressEnter":false');
  });
});
