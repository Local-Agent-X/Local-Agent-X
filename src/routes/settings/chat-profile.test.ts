// The picker's route: who may use it, what it says, and that a chat is set to one
// of the loosest settings only after the user read what it stops asking about.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { looserChatText } from "../../autonomy/asking-rules-text.js";
import { _resetChatProfilesForTest, chatChoiceOf, setChatChoice } from "../../autonomy/chat-profile.js";
import { deedsOf } from "../../autonomy/deeds.js";
import { AGENT_IN_COMMAND, loadProfileName, saveProfileName } from "../../autonomy/profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, getProfile, PROFILE_NAMES, risksSetFree } from "../../autonomy/profiles.js";
import { ASK_TEXTS } from "../../tool-execution/ask-texts.js";
import { _resetEnforcedPlanMode, isEnforcedPlanMode, setEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { _setAgentBindingsForTest, agentBindings } from "../../session/agent-binding.js";
import { handleChatProfileRoute } from "./chat-profile.js";

const PATH = "/api/autonomy/chat-profile";
const CHAT = "chat-picker";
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
    for (const profile of ["Wild", AGENT_IN_COMMAND, undefined, "safe"]) expect((await request("POST", { sessionId: CHAT, profile, confirmedFrom: "Power" })).status, String(profile)).toBe(400);
    agentBindings().set(CHAT, "agent-invo");
    expect((await pick("Safe")).status).toBe(409);
    expect((await request("GET")).body.applies).toBe(false);
    expect((await request("DELETE")).handled).toBe(false);
  });
});

describe("what it says and sets", () => {
  it("a chat with no choice follows the app's setting, by name", async () => {
    saveProfileName("Developer");
    const { body } = await request("GET");
    expect(body).toMatchObject({ applies: true, choice: null, effective: "Developer", app: "Developer", compared: "same", plan: false });
    expect(body.options.map((o: { id: string }) => o.id)).toEqual(["Plan", ...PROFILE_NAMES]);
  });

  it("sets one chat, tells every window which, and leaves the app's setting alone", async () => {
    const { status, body } = await pick("Normal");
    expect([status, body.choice, body.effective, body.app, body.compared]).toEqual([200, "Normal", "Normal", "Power", "stricter"]);
    expect(loadProfileName()).toBe("Power");
    expect(chatChoiceOf("chat-another")).toBeUndefined();
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { chatProfile: { sessionId: CHAT } } });
  });

  it("plan mode goes on with no question, and picking a setting ends it", async () => {
    expect((await request("POST", { sessionId: CHAT, plan: true })).body.plan).toBe(true);
    expect(isEnforcedPlanMode(CHAT)).toBe(true);
    expect((await pick("Normal")).body).toMatchObject({ plan: false, choice: "Normal" });
    expect(isEnforcedPlanMode(CHAT)).toBe(false);
  });
});

describe("before one of the loosest settings", () => {
  it("nothing is set until the user confirmed the words about what the chat is under", async () => {
    const asked = await pick("Autonomous");
    expect([asked.status, asked.body.from]).toEqual([409, "Power"]);
    expect(asked.body.confirm).toBe(looserChatText(getProfile("Power"), getProfile("Autonomous"), false));
    expect((await pick("Autonomous", { confirmedFrom: true })).status).toBe(409);
    expect(chatChoiceOf(CHAT)).toBeUndefined();
    setChatChoice(CHAT, "Safe"); // at the desk, while the phone asks
    const again = await pick("Autonomous", { confirmedFrom: "Power" });
    expect([again.status, again.body.from]).toEqual([409, "Safe"]);
    expect((await pick("Autonomous", { confirmedFrom: "Safe" })).body.choice).toBe("Autonomous");
  });

  it("going back to a looser app setting asks as well, and so does leaving plan mode for one", async () => {
    setChatChoice(CHAT, "Safe");
    expect((await pick(null)).status).toBe(409);
    expect((await pick(null, { confirmedFrom: "Safe" })).body.choice).toBeNull();
    setEnforcedPlanMode(CHAT, true);
    const leaving = await pick("Power");
    expect([leaving.status, leaving.body.from]).toEqual([409, "Plan"]);
    expect(leaving.body.confirm).toContain("Plan mode ends");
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
