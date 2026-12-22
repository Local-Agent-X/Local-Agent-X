// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const panelSource = readFileSync(join(here, "../public/js/terminal-panel.js"), "utf8");
const switchSource = readFileSync(join(here, "../public/js/chat-artifacts.js"), "utf8");
const apiSource = readFileSync(join(here, "../public/js/shared-api.js"), "utf8");

function flush() { return Promise.resolve().then(() => Promise.resolve()); }

describe("terminal side panel", () => {
  let bridge: Record<string, ReturnType<typeof vi.fn>>;
  let input: ((data: string) => void) | null;
  let output: ((data: string, chat?: string) => void) | null;
  let exit: ((event: { exitCode: number }) => void) | null;
  let resizeCallback: (() => void) | null;
  let term: { cols: number; rows: number; write: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    document.body.innerHTML = `<button id="side-tab-agents"></button><button id="side-tab-artifacts"></button><button id="side-tab-browser"></button><button id="side-tab-terminal"></button><button id="agent-feeds-autoopen-toggle"></button><div id="agents-tab-body"></div><div id="artifacts-tab-body"></div><div id="browser-tab-body"></div><div id="terminal-tab-body" style="display:none"><button id="terminal-restart"></button><div id="terminal-host"></div><div id="terminal-unavailable" style="display:none"></div></div>`;
    input = null; output = null; exit = null; resizeCallback = null;
    bridge = {
      create: vi.fn().mockResolvedValue(undefined), write: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined),
      onData: vi.fn((cb) => { output = cb; return vi.fn(); }),
      onExit: vi.fn((cb) => { exit = cb; return vi.fn(); }),
    };
    term = { cols: 90, rows: 30, write: vi.fn(), focus: vi.fn(), dispose: vi.fn() };
    (window as unknown as { desktop?: unknown }).desktop = { terminal: bridge };
    (window as unknown as { Terminal: unknown }).Terminal = class {
      cols = term.cols; rows = term.rows; write = term.write; focus = term.focus; dispose = term.dispose;
      loadAddon() {} open() {} onData(cb: (data: string) => void) { input = cb; }
    };
    (window as unknown as { FitAddon: unknown }).FitAddon = { FitAddon: class { fit() {} } };
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class { constructor(cb: () => void) { resizeCallback = cb; } observe() {} disconnect() {} };
    (window as unknown as { laxBrowserTab: unknown }).laxBrowserTab = { onTabShown: vi.fn(), onTabHidden: vi.fn() };
    (window as unknown as { sessionFolderQuery: unknown }).sessionFolderQuery = new Function(`${apiSource}\nreturn sessionFolderQuery;`)();
    (window as unknown as { chats?: unknown }).chats = [];
    new Function(panelSource)();
    new Function(`${switchSource}\nwindow.switchSidePanelTab = switchSidePanelTab;`)();
  });

  it("creates lazily, forwards exact I/O, and resizes", async () => {
    expect(bridge.create).not.toHaveBeenCalled();
    (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("terminal");
    await flush();
    expect(bridge.create).toHaveBeenCalledWith(90, 30, "", null);
    input!("\u001b[A");
    expect(bridge.write).toHaveBeenCalledWith("\u001b[A", "");
    output!("hello\r\n");
    expect(term.write).toHaveBeenCalledWith("hello\r\n");
    resizeCallback!();
    expect(bridge.resize).toHaveBeenCalledWith(90, 30, "");
  });

  // A code session opened in a folder has no record on the server until its
  // first message: its shell opened in the app's own folder (2026-12-22).
  it("opens a code session's shell in its folder before the session is saved", async () => {
    const w = window as unknown as {
      switchSidePanelTab(tab: string): void; activeChat: { id: string } | null; apiJson: ReturnType<typeof vi.fn>; chats: unknown[];
    };
    w.apiJson = vi.fn(async () => ({ folder: "C:/work/space-game" }));
    w.chats = [{ id: "chat-n", mode: "code", projectId: "proj 1" }];
    w.activeChat = { id: "chat-n" };
    w.switchSidePanelTab("terminal");
    await flush(); await flush();
    expect(w.apiJson).toHaveBeenCalledWith("/api/session-folder?session=chat-n&project=proj%201");
    expect(bridge.create).toHaveBeenLastCalledWith(90, 30, "chat-n", "C:/work/space-game");
  });

  // One shell served every chat (2026-11-22). Each chat now has its own pane
  // and shell, opened in that chat's folder; switching chats swaps the pane
  // and leaves the other chat's shell running.
  it("gives each chat its own shell in its folder, and swaps panes with the chat", async () => {
    const w = window as unknown as {
      switchSidePanelTab(tab: string): void; activeChat: { id: string } | null; apiJson: ReturnType<typeof vi.fn>;
      laxSidePanelChat: { onChatChanged(): void }; laxTerminalPanel: { onChatRemoved(id: string): Promise<void> };
    };
    w.apiJson = vi.fn(async (url: string) => ({ folder: url.includes("chat-a") ? "C:/work/label-check" : null }));
    const panes = () => Array.from(document.querySelectorAll<HTMLElement>("#terminal-host .terminal-chat-pane"));
    const shown = () => panes().map((p) => p.style.display !== "none");

    w.activeChat = { id: "chat-a" };
    w.switchSidePanelTab("terminal");
    await flush(); await flush();
    expect(w.apiJson).toHaveBeenCalledWith("/api/session-folder?session=chat-a");
    expect(bridge.create).toHaveBeenLastCalledWith(90, 30, "chat-a", "C:/work/label-check");

    w.activeChat = { id: "chat-b" };
    w.laxSidePanelChat.onChatChanged();
    await flush(); await flush();
    expect(bridge.create).toHaveBeenLastCalledWith(90, 30, "chat-b", null);
    expect(shown()).toEqual([false, true]);
    expect(bridge.dispose).not.toHaveBeenCalled(); // chat A's shell keeps running

    // Output is written to its own chat's pane, typing goes to the chat on screen.
    output!("from a\r\n", "chat-a");
    expect(term.write).toHaveBeenCalledWith("from a\r\n");
    input!("x");
    expect(bridge.write).toHaveBeenLastCalledWith("x", "chat-b");

    // Back to chat A: its pane again, and no second shell for it.
    w.activeChat = { id: "chat-a" };
    w.laxSidePanelChat.onChatChanged();
    await flush();
    expect(shown()).toEqual([true, false]);
    expect(bridge.create).toHaveBeenCalledTimes(2);

    // A deleted chat's shell goes with it.
    await w.laxTerminalPanel.onChatRemoved("chat-b");
    expect(bridge.dispose).toHaveBeenCalledWith("chat-b");
    expect(panes()).toHaveLength(1);
    w.activeChat = null;
  });

  it("does not start a shell for a chat whose Terminal tab was never shown", async () => {
    const w = window as unknown as { activeChat: { id: string } | null; laxSidePanelChat: { onChatChanged(): void } };
    w.activeChat = { id: "chat-a" };
    w.laxSidePanelChat.onChatChanged();
    await flush();
    expect(bridge.create).not.toHaveBeenCalled();
    w.activeChat = null;
  });

  it("shows terminal, hides browser, and restart disposes before recreating", async () => {
    const browser = (window as unknown as { laxBrowserTab: { onTabHidden: ReturnType<typeof vi.fn> } }).laxBrowserTab;
    (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("terminal");
    await flush();
    expect(document.getElementById("terminal-tab-body")!.style.display).toBe("");
    expect(browser.onTabHidden).toHaveBeenCalled();
    document.getElementById("terminal-restart")!.click();
    await flush(); await flush();
    expect(bridge.dispose).toHaveBeenCalled();
    expect(bridge.create).toHaveBeenCalledTimes(2);
  });

  it("shows a non-desktop message without throwing", async () => {
    delete (window as unknown as { desktop?: unknown }).desktop;
    await (window as unknown as { laxTerminalPanel: { restart(): Promise<void> } }).laxTerminalPanel.restart();
    expect(document.getElementById("terminal-unavailable")!.style.display).toBe("grid");
  });

  it("recovers after PTY creation rejects", async () => {
    bridge.create.mockRejectedValueOnce(new Error("spawn failed"));
    await (window as unknown as { laxTerminalPanel: { restart(): Promise<void> } }).laxTerminalPanel.restart();
    expect(document.getElementById("terminal-unavailable")!.textContent).toContain("failed to start");
    await (window as unknown as { laxTerminalPanel: { restart(): Promise<void> } }).laxTerminalPanel.restart();
    expect(bridge.create).toHaveBeenCalledTimes(2);
    expect(term.focus).toHaveBeenCalledOnce();
  });

  // A pty.node the system cannot load used to kill the whole app at start;
  // now the desktop rejects only the terminal's start, and says why.
  it("shows why the desktop could not start the shell, without the IPC wrapper", async () => {
    const restart = () => (window as unknown as { laxTerminalPanel: { restart(): Promise<void> } }).laxTerminalPanel.restart();
    bridge.create.mockRejectedValueOnce(new Error(
      "Error invoking remote method 'terminal-create': Error: The terminal's native module (node-pty) could not be loaded on this system: "
        + "/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.42' not found (required by pty.node)",
    ));
    await restart();
    expect(document.getElementById("terminal-unavailable")!.textContent).toBe(
      "Terminal failed to start: The terminal's native module (node-pty) could not be loaded on this system: "
        + "/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.42' not found (required by pty.node). Click + to retry.",
    );
    bridge.create.mockRejectedValueOnce(new Error(""));
    await restart();
    expect(document.getElementById("terminal-unavailable")!.textContent).toBe("Terminal failed to start. Click + to retry.");
  });

  it("does not reactivate a PTY that exits during creation", async () => {
    var resolveCreate: () => void = () => undefined;
    bridge.create.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveCreate = resolve; }));
    (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("terminal");
    await flush();
    exit!({ exitCode: 1 });
    resolveCreate();
    await flush();
    expect(term.focus).not.toHaveBeenCalled();
  });

  it("ignores stale startup completion after restart", async () => {
    var resolveFirst: () => void = () => undefined;
    bridge.create.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));
    (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("terminal");
    await flush();
    var restarted = (window as unknown as { laxTerminalPanel: { restart(): Promise<void> } }).laxTerminalPanel.restart();
    await flush();
    resolveFirst();
    await restarted;
    expect(bridge.create).toHaveBeenCalledTimes(2);
    expect(term.focus).toHaveBeenCalledOnce();
  });
});
