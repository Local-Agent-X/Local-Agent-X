// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * What the app's integration added to the independently written history
 * modules (public/js/chat-input-history/): files that travel with an entry and
 * with the draft, a submission stored once per id, a scope rebuilt from a
 * reloaded chat, a hook before a browse takes its snapshot, and the binding's
 * options for files, resizing and soft-wrapped rows. The modules' own
 * behavior is covered by their standalone suite.
 */
import { describe, it, expect } from "vitest";
import { createHistoryStore } from "../public/js/chat-input-history/history-store.js";
import { createHistoryNavigator } from "../public/js/chat-input-history/history-navigator.js";
import { bindTextarea } from "../public/js/chat-input-history/textarea-binding.js";
import { createCaretRowProbe } from "../public/js/chat-input-history/caret-rows.js";

const A = { userId: "u", conversationId: "a" };
const file = (name: string, url: string | null = `/uploads/${name}`) => ({ name, size: 3, type: "text/plain", isImage: false, url, localPath: null });
const state = (value: string, attachments?: unknown[]) => ({ value, selectionStart: value.length, selectionEnd: value.length, selectionDirection: "none", attachments });

describe("store", () => {
  it("keeps the files sent with an entry, and takes a file-only message", () => {
    const store = createHistoryStore();
    expect(store.add(A, "", { attachments: [file("a.txt")] })).toBe(true);
    expect(store.add(A, "  ", {})).toBe(false);
    expect(store.records(A)).toEqual([{ text: "", attachments: [file("a.txt")], id: null, at: null }]);
    expect(store.entries(A)).toEqual([""]);
  });

  it("stores a submission once per id, and still collapses an identical repeat", () => {
    const store = createHistoryStore();
    store.add(A, "one", { id: "m1" });
    store.add(A, "two", { id: "m2" });
    store.add(A, "one", { id: "m1" });
    store.add(A, "two", { id: "m3" });
    expect(store.entries(A)).toEqual(["one", "two"]);
    // Same text with different files is a different message.
    store.add(A, "two", { attachments: [file("b.txt")] });
    expect(store.entries(A)).toEqual(["one", "two", "two"]);
  });

  it("replaceScope rebuilds one scope under the same bounds", () => {
    const store = createHistoryStore({ maxEntriesPerScope: 2 });
    const B = { userId: "u", conversationId: "b" };
    store.add(B, "other");
    store.add(A, "stale");
    store.replaceScope(A, [{ text: "x" }, { text: "y" }, { text: "z" }, { text: "" }]);
    expect(store.entries(A)).toEqual(["y", "z"]);
    expect(store.entries(B)).toEqual(["other"]);
  });

  it("hands out copies: changing a record or its files changes nothing stored", () => {
    const store = createHistoryStore();
    store.add(A, "t", { attachments: [file("a.txt")] });
    const [r] = store.records(A);
    r.text = "changed"; r.attachments[0].name = "evil";
    expect(store.records(A)[0]).toMatchObject({ text: "t", attachments: [{ name: "a.txt" }] });
  });
});

describe("navigator", () => {
  it("a recalled entry brings its own files; the draft's files come back with the draft", () => {
    const store = createHistoryStore();
    store.add(A, "with file", { attachments: [file("a.txt")] });
    store.add(A, "plain");
    const nav = createHistoryNavigator({ store, scope: A });
    const draftFile = { name: "draft.png" };
    let r = nav.up(state("draft", [draftFile]));
    expect(r.value).toBe("plain");
    expect(r.attachments).toEqual([]);
    r = nav.up(state("plain", r.attachments));
    expect(r.value).toBe("with file");
    expect(r.attachments.map((f: { name: string }) => f.name)).toEqual(["a.txt"]);
    r = nav.down(state("with file", r.attachments));
    r = nav.down(state("plain", r.attachments));
    expect(r.isDraft).toBe(true);
    expect(r.value).toBe("draft");
    expect(r.attachments).toEqual([draftFile]);
    expect(r.attachments[0]).toBe(draftFile);
  });

  it("removing or adding a file while browsing ends the browse, like an edit", () => {
    const store = createHistoryStore();
    store.add(A, "e", { attachments: [file("a.txt")] });
    const nav = createHistoryNavigator({ store, scope: A });
    const r = nav.up(state("", []));
    expect(nav.isBrowsing).toBe(true);
    expect(nav.down(state("e", []))).toBeNull();
    expect(nav.isBrowsing).toBe(false);
    void r;
  });

  it("prepareSnapshot runs before each browse's snapshot, and only then", () => {
    const store = createHistoryStore();
    const calls: unknown[] = [];
    const nav = createHistoryNavigator({ store, scope: A, prepareSnapshot: (s: unknown) => { calls.push(s); store.replaceScope(A, [{ text: "seeded" }]); } });
    expect(nav.up(state("")).value).toBe("seeded");
    nav.up(state("seeded"));
    expect(calls).toEqual([A]);
    nav.reset();
    nav.up(state(""));
    expect(calls).toHaveLength(2);
  });

  it("takeDraft ends browsing and hands back the exact draft", () => {
    const store = createHistoryStore();
    store.add(A, "old");
    const nav = createHistoryNavigator({ store, scope: A });
    expect(nav.takeDraft()).toBeNull();
    nav.up({ value: "my draft", selectionStart: 2, selectionEnd: 2, selectionDirection: "none", attachments: [] });
    expect(nav.takeDraft()).toEqual({ value: "my draft", selectionStart: 2, selectionEnd: 2, selectionDirection: "none", attachments: [] });
    expect(nav.isBrowsing).toBe(false);
  });
});

describe("binding options", () => {
  function setup(options: Record<string, unknown>) {
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    const store = createHistoryStore();
    store.add(A, "first");
    store.add(A, "second", { attachments: [file("s.txt")] });
    const nav = createHistoryNavigator({ store, scope: A });
    const handle = bindTextarea(ta, nav, options);
    const press = (key: string) => {
      const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return e.defaultPrevented;
    };
    return { ta, nav, handle, press };
  }

  it("with notifyInput off a recall sends no input event, and onApplied runs instead", () => {
    let pending: unknown[] = [];
    let applied = 0;
    let inputs = 0;
    const { ta, press, handle } = setup({
      notifyInput: false,
      getAttachments: () => pending,
      applyAttachments: (l: unknown[]) => { pending = l; },
      onApplied: () => { applied += 1; },
    });
    ta.addEventListener("input", () => { inputs += 1; });
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("second");
    expect((pending as Array<{ name: string }>).map((f) => f.name)).toEqual(["s.txt"]);
    expect(applied).toBe(1);
    expect(inputs).toBe(0);
    handle.dispose();
  });

  it("isOnEdgeRow can keep the arrow native on a wrapped row", () => {
    let edge = false;
    const { ta, press, handle } = setup({ isOnEdgeRow: () => edge });
    ta.value = "long line";
    expect(press("ArrowUp")).toBe(false);
    expect(ta.value).toBe("long line");
    edge = true;
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("second");
    handle.dispose();
  });
});

describe("caret row probe", () => {
  it("decides by the logical test where there is no layout, and at the ends of the text", () => {
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.value = "abc";
    const probe = createCaretRowProbe(ta);
    ta.setSelectionRange(0, 0);
    expect(probe.isOnEdgeRow("up")).toBe(true);
    ta.setSelectionRange(3, 3);
    expect(probe.isOnEdgeRow("down")).toBe(true);
    probe.dispose();
  });
});
