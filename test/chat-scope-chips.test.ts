// @vitest-environment happy-dom
//
// The composer's scope chips (public/js/chat-scope-chips.js): a chat's project
// picker, or a code session's folder and branch.
//
// 2026-12-22: a code session filed under the Space Game folder showed the
// chat-project picker reading "No project", because a code session's project
// is a folder and the picker lists chat projects only. Picking one from it
// replaced the folder project, so the session lost its folder on its next
// message. A code session now shows where it works instead.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(here, "../public/js", name), "utf8");
const src = read("chat-scope-chips.js");

type Chat = { id: string; mode?: string; projectId?: string; updatedAt?: number };
type Scope = { folder: string | null; branch: string | null; detached: boolean };
type Api = {
  html: (force?: boolean) => string;
  toggleMenu: (ev: unknown, kind: string) => void;
  closeMenu: () => void;
  switchProject: (id: string) => Promise<void>;
};
type W = {
  activeChat: Chat | null; projects: unknown[]; codeFolders: unknown[]; desktop?: Record<string, unknown>;
  apiJson: ReturnType<typeof vi.fn>; updateStatusBar: ReturnType<typeof vi.fn>; showInFolder: ReturnType<typeof vi.fn>;
  switchSidePanelTab: ReturnType<typeof vi.fn>; toggleAgentFeeds: ReturnType<typeof vi.fn>; agentFeedsOpen: boolean;
  saveChats: ReturnType<typeof vi.fn>; renderSidebar: ReturnType<typeof vi.fn>; moveChat: ReturnType<typeof vi.fn>;
};
const w = window as unknown as W;

const SPACE_GAME = "C:\\Users\\p\\workspace\\apps\\Space Game";
const flush = () => new Promise((r) => setTimeout(r, 0));

/** A fresh copy of the module (its per-chat cache starts empty) over the real
 *  helpers it calls; the server's answer is `answer`. */
function load(answer: Scope | Error): Api {
  document.body.innerHTML = '<span id="composer-chips"></span><div id="scope-menu" class="composer-pop" style="display:none"></div>';
  w.apiJson = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
  w.updateStatusBar = vi.fn(() => { document.getElementById("composer-chips")!.innerHTML = api.html(); });
  w.showInFolder = vi.fn();
  w.switchSidePanelTab = vi.fn();
  w.toggleAgentFeeds = vi.fn();
  w.agentFeedsOpen = false;
  w.saveChats = vi.fn();
  w.renderSidebar = vi.fn();
  w.moveChat = vi.fn(async () => {});
  w.projects = [{ id: "proj-docs", name: "Tax <2026>" }];
  w.codeFolders = [{ id: "proj-space", name: "Space Game", workspace: SPACE_GAME, codeFolder: true }];
  delete w.desktop;
  // The real helpers, each taken from its own file so this file's apiJson
  // stays the server stand-in above.
  const real = (file: string, name: string) => new Function(`${read(file)}\nreturn ${name};`)();
  Object.assign(window, {
    esc: real("shared-escape.js", "esc"),
    sessionFolderQuery: real("shared-api.js", "sessionFolderQuery"),
    chatModeOf: real("sidebar-mode.js", "chatModeOf"),
  });
  const api: Api = new Function(`${src}
    return { html: laxScopeChipsHtml, toggleMenu: toggleScopeMenu, closeMenu: closeScopeMenu, switchProject: quickSwitchProject };`)();
  return api;
}

/** Render into the row, as updateStatusBar does. */
function render(api: Api): HTMLElement {
  const chips = document.getElementById("composer-chips")!;
  chips.innerHTML = api.html();
  return chips;
}

const menuRows = () => [...document.querySelectorAll<HTMLElement>("#scope-menu .mm-row")];
const click = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

beforeEach(() => {
  (window as unknown as { sidebarMode?: string }).sidebarMode = "chat";
});

describe("a chat's scope: its project picker", () => {
  it("lists chat projects with this chat's selected, and says what a project does", () => {
    const api = load({ folder: null, branch: null, detached: false });
    w.activeChat = { id: "chat-1", projectId: "proj-docs" };
    const select = render(api).querySelector<HTMLSelectElement>("#project-quick-select")!;
    expect([...select.options].map((o) => [o.value, o.textContent, o.selected])).toEqual([
      ["", "No project", false],
      ["proj-docs", "Tax <2026>", true],
    ]);
    // It said the project "controls which agents this chat can spawn"; a
    // project without a team falls back to every agent.
    expect(select.title).toBe("The project this chat belongs to. The agent reads that project's documents in this chat.");
    expect(document.querySelector(".scope-chip")).toBeNull();
    expect(w.apiJson).not.toHaveBeenCalled();
  });

  // test/sidebar-move-chat.test.ts is what the move does.
  it("moves the chat the way the sidebar's menu does, and shows where it is after", async () => {
    const api = load({ folder: null, branch: null, detached: false });
    w.activeChat = { id: "chat-1" };
    await api.switchProject("proj-docs");
    await api.switchProject("");
    expect(w.moveChat.mock.calls).toEqual([["chat-1", "proj-docs"], ["chat-1", ""]]);
    expect(w.updateStatusBar).toHaveBeenCalledTimes(2);
  });
});

describe("a code session's scope: its folder and branch", () => {
  it("never shows the project picker, so no click can replace its folder", () => {
    const api = load({ folder: SPACE_GAME, branch: "main", detached: false });
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    const chips = render(api);
    expect(chips.querySelector("#project-quick-select")).toBeNull();
    expect(chips.textContent).not.toContain("No project");
  });

  it("names the folder the sidebar files it under at once, then the server's folder and branch", async () => {
    const api = load({ folder: "C:\\copies\\space-game-chat-c", branch: "feature/warp", detached: false });
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    const chips = render(api);
    const folder = chips.querySelector<HTMLElement>("#code-folder-chip")!;
    expect(folder.querySelector(".sc-name")!.textContent).toBe("Space Game");
    expect(folder.title).toBe(SPACE_GAME);
    expect(chips.querySelector("#code-branch-chip")).toBeNull();
    // A session not saved yet has no record: its folder's project rides along.
    expect(w.apiJson).toHaveBeenCalledWith("/api/session-folder/git?session=chat-c&project=proj-space");

    await flush();
    // The answer differed, so the row was rendered again: the session's own copy and its branch.
    expect(w.updateStatusBar).toHaveBeenCalledTimes(1);
    expect(chips.querySelector<HTMLElement>("#code-folder-chip")!.title).toBe("C:\\copies\\space-game-chat-c");
    const branch = chips.querySelector<HTMLElement>("#code-branch-chip")!;
    expect(branch.querySelector(".sc-name")!.textContent).toBe("feature/warp");
    expect(branch.title).toBe("On branch feature/warp");
  });

  it("asks the server once, not on every status-bar tick", async () => {
    const api = load({ folder: SPACE_GAME, branch: "main", detached: false });
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    render(api);
    await flush();
    for (let i = 0; i < 5; i++) render(api);
    expect(w.apiJson).toHaveBeenCalledTimes(1);
  });

  it("shows no branch chip for a folder that is not a repository, and a commit when on no branch", async () => {
    const plain = load({ folder: SPACE_GAME, branch: null, detached: false });
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    render(plain);
    await flush();
    expect(document.querySelector("#code-folder-chip")).not.toBeNull();
    expect(document.querySelector("#code-branch-chip")).toBeNull();

    const detached = load({ folder: SPACE_GAME, branch: "a1b2c3d", detached: true });
    render(detached);
    await flush();
    expect(document.querySelector<HTMLElement>("#code-branch-chip")!.title).toBe("Not on a branch: at commit a1b2c3d");
  });

  it("says so when the session has no folder, and offers no menu for it", async () => {
    const api = load({ folder: null, branch: null, detached: false });
    w.activeChat = { id: "chat-loose", mode: "code" };
    render(api);
    await flush();
    const chip = document.querySelector<HTMLElement>("#code-folder-chip")!;
    expect(chip.textContent).toBe("No folder");
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("onclick")).toBeNull();
  });

  it("keeps what it shows when the server cannot answer", async () => {
    const api = load(new Error("offline"));
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    render(api);
    await flush();
    expect(render(api).querySelector(".sc-name")!.textContent).toBe("Space Game");
    expect(w.updateStatusBar).not.toHaveBeenCalled();
  });

  it("writes a folder's name and path as text, never as markup", async () => {
    const hostile = 'C:\\x\\<img src=x onerror=alert(1)>"q';
    const api = load({ folder: hostile, branch: '<b>"main"</b>', detached: false });
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    render(api);
    await flush();
    const chips = document.getElementById("composer-chips")!;
    expect(chips.querySelector("img")).toBeNull();
    expect(chips.querySelector("b")).toBeNull();
    expect(chips.querySelector<HTMLElement>("#code-folder-chip")!.title).toBe(hostile);
    expect(chips.querySelector("#code-branch-chip .sc-name")!.textContent).toBe('<b>"main"</b>');
    api.toggleMenu(null, "folder");
    expect(document.querySelector("#scope-menu img")).toBeNull();
    expect(document.querySelector(".scope-menu-path")!.textContent).toBe(hostile);
  });
});

describe("the chips' menus", () => {
  async function codeSession(desktop?: Record<string, unknown>): Promise<Api> {
    const api = load({ folder: SPACE_GAME, branch: "main", detached: false });
    if (desktop) w.desktop = desktop;
    w.activeChat = { id: "chat-c", mode: "code", projectId: "proj-space" };
    render(api);
    await flush();
    return api;
  }
  const clipboard = () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  };

  it("offers the folder its path in the desktop app: shown, copied, or opened in the terminal", async () => {
    const api = await codeSession({ revealFile: vi.fn(), terminal: {} });
    api.toggleMenu(null, "folder");
    expect(document.getElementById("scope-menu")!.style.display).toBe("block");
    expect(document.querySelector(".scope-menu-path")!.textContent).toBe(SPACE_GAME);
    const labels = menuRows().map((r) => r.textContent);
    expect(labels).toHaveLength(3);
    expect(labels[0]).toMatch(/^Show in (Explorer|Finder|file manager)$/);
    expect(labels.slice(1)).toEqual(["Copy path", "Open in terminal"]);

    click(menuRows()[0]);
    expect(w.showInFolder).toHaveBeenCalledWith(SPACE_GAME);
    expect(document.getElementById("scope-menu")!.style.display).toBe("none");

    api.toggleMenu(null, "folder");
    click(menuRows()[2]);
    // The side panel is opened if it was shut, then turned to the Terminal tab.
    expect(w.toggleAgentFeeds).toHaveBeenCalledTimes(1);
    expect(w.switchSidePanelTab).toHaveBeenCalledWith("terminal");
  });

  it("offers a browser tab only what it can do", async () => {
    const api = await codeSession();
    api.toggleMenu(null, "folder");
    expect(menuRows().map((r) => r.textContent)).toEqual(["Copy path"]);
  });

  it("copies the path and the branch name", async () => {
    const api = await codeSession();
    const writeText = clipboard();
    api.toggleMenu(null, "folder");
    click(menuRows()[0]);
    expect(writeText).toHaveBeenLastCalledWith(SPACE_GAME);
    api.toggleMenu(null, "branch");
    expect(menuRows().map((r) => r.textContent)).toEqual(["Copy branch name"]);
    click(menuRows()[0]);
    expect(writeText).toHaveBeenLastCalledWith("main");
  });

  it("has nothing that changes a branch", async () => {
    const api = await codeSession({ revealFile: vi.fn(), terminal: {} });
    api.toggleMenu(null, "branch");
    expect(menuRows().map((r) => r.textContent)).toEqual(["Copy branch name"]);
    expect(src).not.toMatch(/checkout|switch branch/i);
  });

  it("opens one menu at a time, and a second click on its chip closes it", async () => {
    const api = await codeSession();
    api.toggleMenu(null, "folder");
    expect(document.getElementById("code-folder-chip")!.classList.contains("open")).toBe(true);
    api.toggleMenu(null, "branch");
    expect(document.getElementById("code-folder-chip")!.classList.contains("open")).toBe(false);
    expect(document.getElementById("code-branch-chip")!.classList.contains("open")).toBe(true);
    // A status-bar tick rebuilds the chips under the open menu: it stays marked.
    expect(render(api).querySelector("#code-branch-chip")!.classList.contains("open")).toBe(true);
    api.toggleMenu(null, "branch");
    expect(document.getElementById("scope-menu")!.style.display).toBe("none");
    expect(document.querySelector(".scope-chip.open")).toBeNull();
  });
});
