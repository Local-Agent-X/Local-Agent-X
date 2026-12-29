// @vitest-environment happy-dom
//
// The settings show the server's words for what asks, and nothing of their own:
// the profile lists, Agent in Command's question, and a personal agent's
// switches. When the words can't be read, no switch is lost on Save and Agent
// in Command is not turned on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askingTexts } from "../src/autonomy/asking-rules-text.js";

const w = window as unknown as Record<string, any>;
const script = (file: string, returns: string) => new Function(`${readFileSync(join(__dirname, "../public/js", file), "utf8")}\nreturn ${returns};`)();
const answer = (body: unknown, ok = true) => ({ ok, json: async () => body });
const list = (id: string, ...names: string[]) => `<fieldset id="${id}" data-autonomy-profiles>${names.map((name) => `<label class="profile-choice"><input type="radio" name="${id}" value="${name}"><span class="profile-says"></span></label>`).join("")}</fieldset>`;
const chosen = () => document.querySelector<HTMLInputElement>("#cfg-autonomy-profile input:checked")?.value;
async function settle() { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }

const texts = askingTexts();
let readable: boolean;
let posts: any[];
beforeEach(() => {
  vi.spyOn(globalThis, "setInterval").mockReturnValue(0 as never);
  readable = true;
  posts = [];
  document.body.innerHTML = "";
  w.apiFetch = async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method) { posts.push({ path, ...JSON.parse(init.body!) }); return answer({ profile: posts.at(-1).profile }); }
    if (path === "/api/autonomy/texts") return readable ? answer(texts) : answer({}, false);
    if (path.endsWith("/connectors")) return answer({ connectors: [] });
    return answer({}, false);
  };
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the profile list", () => {
  const status = () => document.getElementById("autonomy-profile-status")!.textContent;
  async function open(): Promise<Record<string, (...args: unknown[]) => Promise<void>>> {
    document.body.innerHTML = `${list("cfg-autonomy-profile", "Power", "Agent in Command")}<div id="autonomy-profile-status"></div>${list("new-cron-profile", "", "Autonomous")}`;
    script("ask-texts.js", "null");
    const page = script("settings-file-access.js", "{ showAutonomyProfile, setAutonomyProfile, describeAutonomyProfiles }");
    await page.describeAutonomyProfiles();
    await page.showAutonomyProfile("Power");
    return page;
  }

  it("says of each profile what the server says, wherever one is chosen", async () => {
    await open();
    expect([...document.querySelectorAll(".profile-says")].map((o) => o.textContent)).toEqual([texts.profiles.Power.summary, texts.profiles["Agent in Command"].summary, "", texts.profiles.Autonomous.summary]);
    expect(status()).toBe(texts.profiles.Power.status);
  });

  it("asks with the server's words before Agent in Command goes on", async () => {
    const page = await open();
    const question = vi.fn((_text: string) => true);
    w.confirm = question;
    await page.setAutonomyProfile("Agent in Command");
    expect(question.mock.calls[0][0]).toContain(texts.profiles["Agent in Command"].confirm);
    expect(posts).toEqual([{ path: "/api/autonomy/profile", profile: "Agent in Command", acceptedAgentInCommand: true }]);
    expect(status()).toBe(texts.profiles["Agent in Command"].status);
  });

  it("does not turn it on when what it does can't be said", async () => {
    readable = false;
    const page = await open();
    const question = vi.fn(() => true);
    w.confirm = question;
    await page.setAutonomyProfile("Agent in Command");
    expect(question).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
    expect(chosen()).toBe("Power");
    expect(status()).toContain("was not turned on");
  });
});

describe("when the words never come", () => {
  async function opened(current: string): Promise<{ page: Record<string, (...args: unknown[]) => Promise<void>>; choices: HTMLFieldSetElement }> {
    const usual = w.apiFetch;
    w.apiFetch = (path: string, init?: { method?: string }) =>
      path === "/api/autonomy/texts" ? new Promise(() => {}) : path === "/api/autonomy/profile" && !init?.method ? Promise.resolve(answer({ profile: current })) : usual(path, init);
    document.body.innerHTML = `${list("cfg-autonomy-profile", "Power", "Agent in Command")}<div id="autonomy-profile-status"></div>`;
    script("ask-texts.js", "null");
    const added = vi.spyOn(document, "addEventListener");
    const page = script("settings-file-access.js", "{ setAutonomyProfile }");
    for (const [event, ready] of added.mock.calls) if (event === "DOMContentLoaded") void (ready as () => unknown)();
    await settle();
    return { page, choices: document.getElementById("cfg-autonomy-profile") as HTMLFieldSetElement };
  }

  it("the list still shows the profile, and Agent in Command can be turned off", async () => {
    const { page, choices } = await opened("Agent in Command");
    expect([chosen(), choices.disabled]).toEqual(["Agent in Command", false]);
    void page.setAutonomyProfile("Power");
    await settle();
    expect(posts).toEqual([{ path: "/api/autonomy/profile", profile: "Power", acceptedAgentInCommand: false }]);
    expect([chosen(), choices.disabled]).toEqual(["Power", false]);
  });

  it("it is not turned on, and says so after a wait", async () => {
    const { page } = await opened("Power");
    vi.useFakeTimers();
    try {
      script("ask-texts.js", "null");
      const asked = page.setAutonomyProfile("Agent in Command");
      await vi.advanceTimersByTimeAsync(10_000);
      await asked;
    } finally { vi.useRealTimers(); }
    expect(posts).toEqual([]);
    expect(chosen()).toBe("Power");
    expect(document.getElementById("autonomy-profile-status")!.textContent).toContain("was not turned on");
  });
});

describe("a personal agent's settings", () => {
  const AGENT = {
    id: "a1", name: "Rita", icon: "", instructions: "", connectors: [], tools: [], trustedSites: ["shop.test"],
    freed: { actions: ["shell"], delete: true }, jobs: [{ id: "job-0000000a", name: "Mail", purpose: "Mail", freed: { actions: ["publish"] } }],
  };
  async function open(): Promise<HTMLElement> {
    for (const [file, name] of [["ask-texts", "laxAskTexts"], ["personal-agents", "laxPersonalAgents"], ["personal-agent-permissions", "laxAgentPermissions"], ["personal-agent-trusted", "laxAgentTrusted"], ["personal-agent-jobs", "laxAgentJobs"], ["personal-agent-settings", "laxAgentSettings"]]) {
      w[name] = script(`${file}.js`, `typeof ${name} === "undefined" ? window.${name} : ${name}`);
    }
    w.laxAgentSettings.openCard(AGENT);
    await settle();
    return document.getElementById("agent-card")!;
  }

  it("shows every one of the server's words about it", async () => {
    const shown = (await open()).textContent!;
    const { command, permissions, job, trusted, notes } = texts.agent;
    for (const text of [command.label, command.note, permissions.intro, permissions.switchesNote, permissions.still, job.section, job.label, job.note, trusted, notes.label, notes.note, ...Object.values(permissions.actions), ...Object.values(permissions.switches)]) {
      expect(shown).toContain(text);
    }
  });

  it("keeps what is ticked on Save when the words can't be read", async () => {
    readable = false;
    const card = await open();
    expect(card.textContent).toContain("Could not load what this does.");
    [...card.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    expect(posts[0].freed).toEqual({ actions: ["shell"], delete: true });
    expect(posts[0].jobs[0].freed).toEqual({ actions: ["publish"] });
  });
});
