// The picker's route: who may use it, what it says, and that a chat is set to one
// of the loosest settings only after the user read what it stops asking about.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { askingTexts, CHOICES_UNREADABLE, looserChatText, startOverText } from "../../autonomy/asking-rules-text.js";
import { _resetChatProfilesForTest, chatChoiceOf, setChatChoice } from "../../autonomy/chat-profile.js";
import { deedsOf } from "../../autonomy/deeds.js";
import { AGENT_IN_COMMAND, loadProfileName, saveProfileName } from "../../autonomy/profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, getProfile, PROFILE_NAMES, risksSetFree } from "../../autonomy/profiles.js";
import { ASK_TEXTS } from "../../tool-execution/ask-texts.js";
import { _resetEnforcedPlanMode, isEnforcedPlanMode, setEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { _setAgentBindingsForTest, agentBindings } from "../../session/agent-binding.js";
import { handleChatProfileRoute } from "./chat-profile.js";

// Another program holds the file open, so that it can't be renamed.
const held = vi.hoisted(() => ({ open: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: (from: string, to: string) => {
    if (held.open && String(to).includes(".unreadable-")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    fs.renameSync(from, to);
  } };
});

const PATH = "/api/autonomy/chat-profile";
const CHAT = "chat-picker";
const PHONE_LINES = JSON.parse(readFileSync(new URL("./chat-profile.phone-lines.json", import.meta.url), "utf-8")) as Record<string, { line: string; summary: string; status: string }>;
const broadcastAll = vi.fn();
let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-chat-profile-route-"));
  process.env.LAX_DATA_DIR = dir;
  _setAgentBindingsForTest(null);
  _resetChatProfilesForTest();
  _resetEnforcedPlanMode();
  broadcastAll.mockClear();
});
afterEach(() => {
  held.open = false;
  vi.useRealTimers();
  _setAgentBindingsForTest(null);
  _resetChatProfilesForTest();
  _resetEnforcedPlanMode();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

async function request(method: string, body?: unknown, { role = "operator", path = `${PATH}?session=${CHAT}` } = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]), { headers: {} });
  const res = { statusCode: 0, body: "", setHeader() {}, writeHead(s: number) { res.statusCode = s; return res; }, end(c?: string) { res.body = c ?? ""; return res; } };
  const handled = await handleChatProfileRoute(method, new URL(`http://127.0.0.1${path}`), req as never, res as never, { broadcastAll } as never, role as never);
  return { handled, status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}
const pick = (profile: string | null, more: object = {}) => request("POST", { sessionId: CHAT, profile, ...more });
/** Asked, and answered yes at once. */
const agreed = async (profile: string | null) => pick(profile, { confirmed: (await pick(profile)).body.confirm.token });

describe("who may set it", () => {
  it("only the operator, and nothing is changed for anyone else", async () => {
    for (const role of ["agent", "viewer", "user", ""]) {
      expect((await request("POST", { sessionId: CHAT, profile: "Safe" }, { role })).status, role).toBe(403);
      expect((await request("GET", undefined, { role })).status, role).toBe(403);
    }
    expect(chatChoiceOf(CHAT)).toBeUndefined();
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("refuses what it can't read, a setting looser than any there is, and a chat with rules of its own", async () => {
    for (const body of ["{", "null", {}, { sessionId: 4, profile: "Safe" }]) expect((await request("POST", body)).status).toBe(400);
    for (const profile of ["Wild", AGENT_IN_COMMAND, undefined, "safe"]) expect((await request("POST", { sessionId: CHAT, profile, confirmed: "Power" })).status, String(profile)).toBe(400);
    agentBindings().set(CHAT, "agent-invo");
    expect((await pick("Safe")).status).toBe(409);
    expect((await request("GET")).body.applies).toBe(false);
    expect((await request("DELETE")).handled).toBe(false);
  });

  it("offers nothing in a chat held over a messaging channel, whose turns would not go by it", async () => {
    for (const id of ["wa-15555550123", "tg-123", "dc-9", "sl-9", "linked:sam"]) {
      expect((await request("GET", undefined, { path: `${PATH}?session=${encodeURIComponent(id)}` })).body.applies, id).toBe(false);
      expect((await request("POST", { sessionId: id, profile: "Safe" })).status, id).toBe(409);
    }
  });
});

describe("what it says and sets", () => {
  it("a chat with no choice follows the app's setting, by name", async () => {
    saveProfileName("Developer");
    const { body } = await request("GET");
    expect(body).toMatchObject({ applies: true, choice: null, effective: "Developer", app: "Developer", compared: "same", plan: false });
    expect(body.options.map((o: { id: string }) => o.id)).toEqual(["Plan", ...PROFILE_NAMES]);
  });

  it("gives all that each setting's text says, what is not asked about too", async () => {
    const { profiles } = askingTexts();
    const { body } = await request("GET");
    expect(body.options.slice(1)).toEqual(PROFILE_NAMES.map((id) => ({ id, summary: profiles[id].summary, status: profiles[id].status })));
  });

  // The paired phone shows a line of its own for a setting only while the text it was
  // written from is exactly the one sent. This copy of its file says when that ends.
  it.each(Object.entries(PHONE_LINES))("the phone's line for %s was written from the text sent now", async (id, { line, summary, status }) => {
    const sent = (await request("GET")).body.options.find((o: { id: string }) => o.id === id);
    expect(sent, `The words for ${id} changed, so the phone no longer shows its line "${line}" but these words whole. `
      + "Read the line against them, correct app/src/chat/permissionLines.json in agentxos-mobile, and copy that file to src/routes/settings/chat-profile.phone-lines.json.").toEqual({ id, summary, status });
  });

  it("sets one chat, tells every window which, and leaves the app's setting alone", async () => {
    const { status, body } = await pick("Normal");
    expect([status, body.choice, body.effective, body.app, body.compared]).toEqual([200, "Normal", "Normal", "Power", "stricter"]);
    expect(loadProfileName()).toBe("Power");
    expect(chatChoiceOf("chat-another")).toBeUndefined();
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { chatProfile: { sessionId: CHAT } } });
  });

  it("says neither is the stricter where that is so", async () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    setChatChoice(CHAT, "Autonomous");
    expect((await request("GET")).body).toMatchObject({ effective: "Autonomous", app: AGENT_IN_COMMAND, compared: "different" });
  });

  it("plan mode goes on with no question, and picking a setting ends it, which it says before the pick", async () => {
    expect((await request("GET")).body.note).toBeNull();
    const on = (await request("POST", { sessionId: CHAT, plan: true })).body;
    expect(on.plan).toBe(true);
    expect(on.note).toContain("Picking a setting ends it");
    expect(isEnforcedPlanMode(CHAT)).toBe(true);
    expect((await pick("Normal")).body).toMatchObject({ plan: false, choice: "Normal" });
    expect(isEnforcedPlanMode(CHAT)).toBe(false);
  });
});

describe("before one of the loosest settings", () => {
  it("nothing is set until the user confirmed the words about what the chat is under", async () => {
    const asked = await pick("Autonomous");
    expect(asked.status).toBe(409);
    expect(asked.body.confirm).toMatchObject({ title: "Use Autonomous in this chat?", yes: "Use Autonomous", words: looserChatText(getProfile("Power"), getProfile("Autonomous"), false) });
    for (const confirmed of [true, "Power", ""]) expect((await pick("Autonomous", { confirmed })).status).toBe(409);
    expect(chatChoiceOf(CHAT)).toBeUndefined();
    setChatChoice(CHAT, "Safe"); // at the desk, while the phone asks
    const again = await pick("Autonomous", { confirmed: asked.body.confirm.token });
    expect([again.status, again.body.confirm.words]).toEqual([409, looserChatText(getProfile("Safe"), getProfile("Autonomous"), false)]);
    expect((await pick("Autonomous", { confirmed: again.body.confirm.token })).body.choice).toBe("Autonomous");
  });

  it("a yes is to what was asked and nothing else: not to what the app's setting became, another setting, another chat, or what was beneath plan mode", async () => {
    saveProfileName("Power");
    setChatChoice(CHAT, "Safe");
    const following = (await pick(null)).body.confirm;
    expect(following.title).toBe("Use your settings (Power) in this chat?");
    expect((await pick("Power", { confirmed: following.token })).status).toBe(409);
    setChatChoice("chat-second", "Safe");
    expect((await request("POST", { sessionId: "chat-second", profile: null, confirmed: following.token })).status).toBe(409);
    saveProfileName(AGENT_IN_COMMAND, true);
    const now = await pick(null, { confirmed: following.token });
    expect([now.status, now.body.confirm.title]).toEqual([409, `Use your settings (${AGENT_IN_COMMAND}) in this chat?`]);
    expect(chatChoiceOf(CHAT)).toBe("Safe");

    setChatChoice(CHAT, "Power");
    setEnforcedPlanMode(CHAT, true);
    const planned = (await pick("Autonomous")).body.confirm;
    setChatChoice(CHAT, "Safe");
    expect((await pick("Autonomous", { confirmed: planned.token })).status).toBe(409);
    // Also where the words are the same for both.
    setChatChoice(CHAT, "Autonomous");
    const alike = (await pick("Power")).body.confirm;
    setChatChoice(CHAT, "Power");
    const other = await pick("Power", { confirmed: alike.token });
    expect([other.status, other.body.confirm.words]).toEqual([409, alike.words]);
    const inPlan = (await pick("Autonomous")).body.confirm;
    setEnforcedPlanMode(CHAT, false);
    expect((await pick("Autonomous", { confirmed: inPlan.token })).status).toBe(409);
    setEnforcedPlanMode(CHAT, true);
    expect((await agreed("Autonomous")).status).toBe(200);
  });

  it("a yes is good once, and for a few minutes", async () => {
    const { token } = (await pick("Autonomous")).body.confirm;
    expect((await pick("Autonomous", { confirmed: token })).status).toBe(200);
    setChatChoice(CHAT, null); // exactly as it was when they were asked
    expect((await pick("Autonomous", { confirmed: token })).status).toBe(409);
    // Shown for another question, it is spent as well.
    const second = (await pick("Autonomous")).body.confirm.token;
    setChatChoice(CHAT, "Safe");
    await pick("Autonomous", { confirmed: second });
    setChatChoice(CHAT, null);
    expect((await pick("Autonomous", { confirmed: second })).status).toBe(409);
    const late = (await pick("Autonomous")).body.confirm.token;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    expect((await pick("Autonomous", { confirmed: late })).status).toBe(409);
    expect(chatChoiceOf(CHAT)).toBeUndefined();
  });

  it("a yes from before the server started again is none", async () => {
    const { token } = (await pick("Autonomous")).body.confirm;
    vi.resetModules();
    const again = await import("./chat-profile.js");
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ sessionId: CHAT, profile: "Autonomous", confirmed: token }))]), { headers: {} });
    let status = 0;
    const res = { setHeader() {}, writeHead(s: number) { status = s; return res; }, end() { return res; } };
    await again.handleChatProfileRoute("POST", new URL(`http://127.0.0.1${PATH}`), req as never, res as never, { broadcastAll } as never, "operator" as never);
    expect(status).toBe(409);
  });

  it("going back to a looser app setting asks as well, and so does leaving plan mode for one", async () => {
    setChatChoice(CHAT, "Safe");
    expect((await pick(null)).status).toBe(409);
    expect((await agreed(null)).body.choice).toBeNull();
    setEnforcedPlanMode(CHAT, true);
    const leaving = await pick("Power");
    expect(leaving.status).toBe(409);
    expect(leaving.body.confirm.words).toContain("Plan mode ends");
    expect(isEnforcedPlanMode(CHAT)).toBe(true);
  });

  it("back under Agent in Command asks, whatever the chat was under", async () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    for (const choice of PROFILE_NAMES) {
      setChatChoice(CHAT, choice);
      expect((await pick(null)).status, choice).toBe(409);
    }
  });

  it("a stricter setting, or a looser one that still asks before it sends, asks nothing", async () => {
    for (const profile of ["Developer", "Safe", "Normal", "Developer"]) expect((await pick(profile)).status, profile).toBe(200);
  });

  it("the words name everything the profile tables set free, and nothing they don't", () => {
    for (const from of PROFILE_NAMES) for (const to of ["Power", "Autonomous"] as const) {
      const freed = risksSetFree(getProfile(from), getProfile(to));
      const [said] = looserChatText(getProfile(from), getProfile(to), false).split("It still asks before");
      for (const risk of Object.keys(getProfile(from).rules) as typeof freed) {
        if (risk === "money") continue; // every payment asks by a gate of its own, and the words say so
        const words = risk === "secrets" ? [ASK_TEXTS["vault-secret"]] : deedsOf([risk]).filter((d) => !d.agentOnly).map((d) => d.before);
        for (const word of words) expect(said.includes(word), `${from} to ${to}: ${word}`).toBe(freed.includes(risk));
      }
      expect(looserChatText(getProfile(from), getProfile(to), false).split("It still asks before")[1]).toContain(ASK_TEXTS.money);
    }
    expect(looserChatText(getProfile("Power"), AGENT_IN_COMMAND_PROFILE, false)).toContain(ASK_TEXTS["private-content"]);
  });
});

describe("when the chats' settings can't be read", () => {
  it("says so, changes none, and starts them over only on the user's yes to what that does", async () => {
    saveProfileName("Power");
    writeFileSync(join(dir, "session-permission-choices.json"), '{"choices":{"chat-strict":"Sa');
    expect((await request("GET")).body).toMatchObject({ unreadable: true, effective: "Safe", note: CHOICES_UNREADABLE });
    const refused = await pick("Normal");
    expect([refused.status, refused.body.error, refused.body.confirm]).toEqual([409, CHOICES_UNREADABLE, undefined]);
    const over = (more: object = {}) => request("POST", { sessionId: CHAT, startOver: true, ...more });
    const asked = await over();
    expect([asked.status, asked.body.confirm.words]).toEqual([409, startOverText("Power")]);
    expect((await request("GET")).body.unreadable).toBe(true);
    saveProfileName("Autonomous");
    expect((await over({ confirmed: asked.body.confirm.token })).status).toBe(409);
    saveProfileName("Power");
    expect((await over({ confirmed: (await over()).body.confirm.token })).body).toMatchObject({ unreadable: false, note: null, effective: "Power" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { autonomyProfile: "Power" } });
    expect((await over()).body.confirm).toBeUndefined();
  });

  const file = () => join(dir, "session-permission-choices.json");
  const over = (more: object = {}) => request("POST", { sessionId: CHAT, startOver: true, ...more });

  it("a yes to start one over does not clear the next that breaks", async () => {
    writeFileSync(file(), "{one");
    const unused = (await over()).body.confirm.token;
    expect((await over({ confirmed: (await over()).body.confirm.token })).status).toBe(200);
    writeFileSync(file(), "{two");
    _resetChatProfilesForTest();
    expect((await over({ confirmed: unused })).status).toBe(409);
    expect(readFileSync(file(), "utf-8")).toBe("{two");
  });

  it("says what to do when the old file can't be set aside, and can be tried again", async () => {
    writeFileSync(file(), "{broken");
    held.open = true;
    const failed = await over({ confirmed: (await over()).body.confirm.token });
    expect(failed.status).toBe(500);
    for (const said of ["EBUSY", "close it", "choose Start over again", file()]) expect(failed.body.error).toContain(said);
    expect([readFileSync(file(), "utf-8"), (await request("GET")).body.unreadable]).toEqual(["{broken", true]);
    held.open = false;
    expect((await over({ confirmed: (await over()).body.confirm.token })).body).toMatchObject({ unreadable: false });
  });
});
