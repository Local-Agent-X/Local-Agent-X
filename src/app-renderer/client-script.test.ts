import { describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import { renderClientScript } from "./client-script.js";

/** Runs the emitted page script once against `body`, with `state` as the poll's answer. */
async function pollOnce(body: string, state: unknown) {
  const window = new Window();
  const document = window.document;
  document.body.innerHTML = `<div id="app-status"></div>${body}`;
  const requests: { url: string; body?: string }[] = [];
  const fetchStub = vi.fn(async (url: string, init?: { body?: string }) => {
    requests.push({ url, body: init?.body });
    return { ok: true, json: async () => state };
  });
  const script = renderClientScript("demo", "http://api", "tok");
  new Function("window", "document", "fetch", "setInterval", "Event", script)(
    window, document, fetchStub, () => 0, window.Event,
  );
  await vi.waitFor(() => expect(document.getElementById("app-status")!.textContent).not.toBe(""));
  await new Promise((resolve) => setImmediate(resolve));
  const el = (id: string) => document.getElementById(id)!;
  return { document, el, requests };
}

describe("renderClientScript: a poll writes the state into the page", () => {
  it("sets inputs, bound targets and plain elements, and skips unknown ids", async () => {
    const { document, el } = await pollOnce(
      `<input id="name"><input id="on" type="checkbox">
       <div id="stat"><b data-bind="value"></b></div>
       <div id="bar"><i class="app-progress-fill" data-bind="value"></i></div>
       <div id="label"><span data-bind="text"></span></div>
       <p id="plain"></p>`,
      { componentValues: { missing: 1, name: "Ada", on: 1, stat: 42, bar: 250, label: "<b>hi</b>", plain: "<i>x</i>" } },
    );
    expect((el("name") as unknown as { value: string }).value).toBe("Ada");
    expect((el("on") as unknown as { checked: boolean }).checked).toBe(true);
    expect(el("stat").textContent).toBe("42");
    expect((document.querySelector("#bar i") as unknown as { style: { width: string } }).style.width).toBe("100%");
    expect(document.querySelector("#label span")!.textContent).toBe("<b>hi</b>");
    expect(el("plain").textContent).toBe("<i>x</i>");
    expect(el("app-status").className).toBe("app-status connected");
  });

  it("escapes row cells and list items", async () => {
    const { document } = await pollOnce(
      `<table id="t"><tbody data-bind="rows"></tbody></table><div id="l"><ul data-bind="items"></ul></div>`,
      { componentValues: { t: [["<b>a</b>", 2], "not a row"], l: ["<img src=x>", "ok"] } },
    );
    expect(document.querySelector("#t tbody")!.innerHTML)
      .toBe("<tr><td>&lt;b&gt;a&lt;/b&gt;</td><td>2</td></tr><tr></tr>");
    expect(document.querySelector("#l ul")!.innerHTML).toBe("<li>&lt;img src=x&gt;</li><li>ok</li>");
  });

  it("applies values before the queued actions, then consumes the actions", async () => {
    const { el, requests } = await pollOnce(`<p id="p"></p>`, {
      componentValues: { p: "from values" },
      actionQueue: [
        { id: "old", consumed: true, action: "setHtml", target: "p", value: "stale" },
        { id: "a1", action: "setHtml", target: "p", value: "from <b>action</b>" },
      ],
    });
    expect(el("p").innerHTML).toBe("from <b>action</b>");
    expect(requests.at(-1)).toEqual({
      url: "http://api/api/apps/demo/actions/consume",
      body: JSON.stringify({ actionIds: ["a1"] }),
    });
  });

  it("shows Disconnected and leaves the action queue alone when a value cannot be applied", async () => {
    const { el, requests } = await pollOnce(`<p id="p"></p>`, {
      componentValues: { p: Object.create(null) },
      actionQueue: [{ id: "a1", action: "click", target: "p" }],
    });
    expect(el("app-status").textContent).toContain("Disconnected");
    expect(requests).toHaveLength(1);
  });
});
