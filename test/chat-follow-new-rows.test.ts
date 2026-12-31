// @vitest-environment happy-dom
//
// A worker finished while the reader sat at the end of a long reply: its
// report was appended under that reply, below the fold, and the chat stayed
// where it was, so the new message was out of sight (2026-12-04). Rows added
// in place (the worker nudge, a hydrate that extends the thread) and an
// in-place rebuild now keep a reader who was following the end at the end; a
// reader scrolled up into history is left where they are.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
const load = <T>(file: string, ret: string): T => {
	const src = readFileSync(join(here, "../public/js/" + file), "utf8");
	return new Function(`${src}; return ${ret};`)() as T;
};

// happy-dom does no layout: the viewport's bottom is at 600 and the newest
// row's body ends at `contentBottom`, measured against the current scrollTop.
let contentBottom = 0;
function layout(el: HTMLElement) {
	el.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
	const proto = HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
	proto.getBoundingClientRect = function (this: HTMLElement) {
		return { top: 0, bottom: contentBottom - el.scrollTop } as DOMRect;
	};
}

let api: { appendMessagesInPlace: (from: number) => boolean; renderMessages: () => void };
let el: HTMLElement;

beforeEach(() => {
	document.body.innerHTML = '<div id="messages" style="height:600px;overflow:auto"></div>';
	el = document.getElementById("messages")!;
	g.userScrolledUp = false;
	g.activeChat = { id: "s1", messages: [{ role: "user", content: "build it" }] };
	g.ChatStreamStore = { get: () => null, isStreaming: () => false };
	g._liveMessageNodes = new Map();
	g.addMessageEl = (role: string, text: string) => {
		const div = document.createElement("div");
		div.className = "msg " + role;
		div.innerHTML = `<div class="msg-body">${text}</div>`;
		el.appendChild(div);
		return div;
	};
	g.renderMessage = (msg: { role: string; content: string }) => (g.addMessageEl as (r: string, t: string) => HTMLElement)(msg.role, msg.content);
	Object.assign(g, load<object>("chat-render-window.js", "{ drawRowsInBulk, rowsAreInBulk }"));
	Object.assign(g, load<object>("chat-render.js", "{ autoScroll, _applyPinBottom, renderMessages }"));
	api = {
		...load<{ appendMessagesInPlace: (from: number) => boolean }>("chat-render-live.js", "{ appendMessagesInPlace }"),
		renderMessages: g.renderMessages as () => void,
	};
	layout(el);
	el.scrollTop = 1000;
});

const workerReport = () => {
	(g.activeChat as { messages: unknown[] }).messages.push({ role: "user", content: "Worker finished: report ready" });
};

describe("a worker's report landing under the reply", () => {
	it("is scrolled into view when the reader was following the end", () => {
		workerReport();
		contentBottom = 1900; // 300px below the fold at scrollTop 1000
		expect(api.appendMessagesInPlace(1)).toBe(true);
		expect(el.scrollTop).toBe(1300);
	});

	it("leaves a reader who scrolled up into history where they are", () => {
		g.userScrolledUp = true;
		workerReport();
		contentBottom = 1900;
		api.appendMessagesInPlace(1);
		expect(el.scrollTop).toBe(1000);
	});

	it("does not move when the new row already fits on screen", () => {
		workerReport();
		contentBottom = 1500; // ends 100px above the fold
		api.appendMessagesInPlace(1);
		expect(el.scrollTop).toBe(1000);
	});

	// Each row the rebuild adds re-reads "scrolled up" from the half-built
	// list, where a reader far up in history is near its end and read as
	// following: the rebuild then pulled them to the bottom.
	it("an in-place rebuild leaves a reader who scrolled up where they are", () => {
		g.userScrolledUp = true;
		workerReport();
		// Half-built, the list ends just below the reader; built, 300px below the fold.
		let rows = 0;
		const add = g.addMessageEl as (r: string, t: string) => HTMLElement;
		// As the real addMessageEl does (chat-helpers.js), each row runs autoScroll.
		g.addMessageEl = (r: string, t: string) => {
			rows++;
			contentBottom = rows < 2 ? 700 : 1900;
			const div = add(r, t);
			(g.autoScroll as () => void)();
			return div;
		};
		(window as unknown as Record<string, unknown>)._syncScrollBottomBtn = () => {
			g.userScrolledUp = contentBottom - el.scrollTop - 600 > 80;
		};
		try {
			api.renderMessages();
			expect(el.scrollTop).toBe(1000);
			expect(g.userScrolledUp).toBe(true);
		} finally {
			delete (window as unknown as Record<string, unknown>)._syncScrollBottomBtn;
		}
	});

	it("an in-place rebuild keeps a following reader at the end", () => {
		workerReport();
		contentBottom = 1900;
		api.renderMessages();
		expect(el.scrollTop).toBe(1300);
	});
});
