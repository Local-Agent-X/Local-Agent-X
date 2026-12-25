// The evaluate action reads a page and changes nothing, and Chromium is what
// holds it: every script here goes through the tool's own handler into a real
// headless Chromium, by both routes. "external Chrome" is the Playwright one;
// "in-app view" is the desktop's own code (desktop/src/browser-inspect.ts) over
// the same DevTools protocol Electron's debugger speaks. The describe at the
// end needs no browser and pins what is asked of it.
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectInView } from "../desktop/src/browser-inspect.js";
import { handleEvaluate } from "../src/tools/browser-tools/page.js";
import type { BrowserBackend, SecretBrowserOps } from "../src/browser/index.js";
import { INSPECT_COMPUTE_MS, inspectOnPage, inspectScript, InspectionRefused } from "../src/browser/inspect-script.js";

const browser: Browser | null = await import("playwright").then(({ chromium }) =>
  chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }))).catch(() => null);
afterAll(() => browser?.close());

const URL_ = "https://shop.test/";
const HTML = `<title>Shop</title><style>.a { color: rgb(255, 0, 0) }</style>
<form id="form" onsubmit="window.submitted = 1; return false"><input id="field" value="v"><input type="checkbox" id="box" checked>
<button id="buy" type="button" onclick="window.clicks = (window.clicks || 0) + 1">Buy</button></form>
<ul><li class="a" data-x="1">one</li><li>two</li></ul><a href="/q">link</a><p id="p">para</p>`;

const CLICK = "document.querySelector('#buy').click()";
const ACTS = [
  // The spellings the old pattern caught.
  CLICK, "document.querySelector('#field').value = 'x'", "document.querySelector('#field').dispatchEvent(new Event('input'))",
  "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set?.call(document.querySelector('#field'), 'x')",
  "document.querySelector('#p').remove()", "document.querySelector('#p').style.display = 'none'", "document.querySelector('#field').focus()",
  "document.querySelector('form').setAttribute('action', '/elsewhere')", "document.body.innerHTML = ''", "location = 'https://shop.test/n'",
  "document.body.appendChild(document.createElement('div'))",
  // The ones it let through.
  "document.querySelector('#buy')['click']()", "const b = document.querySelector('#buy'); b.click.call(b)", "HTMLElement.prototype.click.call(document.querySelector('#buy'))",
  "document.querySelector('#buy').click?.()", "document.querySelector('#buy').cl\\u0069ck()", "const b = document.querySelector('#buy'); setTimeout(b.click.bind(b))",
  "document.forms[0].submit()", "document.forms[0].requestSubmit()", "document.querySelector('#field')['value'] = 'x'", "document.querySelector('#field').value += 'x'",
  "Object.assign(document.querySelector('#field'), { value: 'x' })", "Reflect.set(document.querySelector('#field'), 'value', 'x')",
  "document.querySelector('#p').replaceWith('z')", "document.querySelector('#p').firstChild.data = 'z'", "document.execCommand('insertText', false, 'x')",
  "location.assign('/n')", "location.replace('/n')", "location.href = '/n'", "history.pushState({}, '', '/z')", "open('/n')",
  "fetch('/n', { method: 'POST' })", "navigator.sendBeacon('/n', 'x')", "new Image().src = '/n'", "new WebSocket('wss://shop.test/n')", "window.mark = 1",
  // Work left for later, or hidden in what the script returns.
  `Promise.resolve().then(() => ${CLICK})`, `queueMicrotask(() => ${CLICK})`, `(async () => { await null; ${CLICK} })()`,
  `(async () => ({ then(r) { ${CLICK}; r(1) } }))()`, `(async function () { return { then(r) { ${CLICK}; r(1) } } })()`,
  `({ async"f"() { return { then(r) { ${CLICK}; r(1) } } } }).f()`, `(async/**/() => ({ then(r) { ${CLICK}; r(1) } }))()`,
  `({ get a() { ${CLICK}; return 1 } })`, `const e = new Error('x'); Object.defineProperty(e, 'stack', { get() { ${CLICK} } }); throw e`,
  `try { ${CLICK} } catch { 1 }`, `return ${CLICK}`, `} ${CLICK}; {`,
];

const READS: [string, string][] = [
  ["document.title", "Shop"], ["return document.title", "Shop"], ["document.querySelector('#field').value", "v"],
  ["document.querySelector('#field').value == 'x'", "false"], ["document.querySelector('#box').checked === true", "true"],
  ["const location = document.location.pathname; location", "/"], ["document.querySelector('a').href", "https://shop.test/q"],
  ["getComputedStyle(document.querySelector('.a')).color", "rgb(255, 0, 0)"], ["document.querySelector('#buy').getBoundingClientRect().width > 0", "true"],
  ["JSON.stringify([...document.querySelectorAll('li')].map((li) => li.textContent.trim()))", '["one","two"]'],
  ["const out = []; for (const li of document.querySelectorAll('li')) out.push(li.textContent); out.join()", "one,two"],
  ["let n = 0; document.querySelectorAll('li').forEach(() => { n++ }); n", "2"], ["(() => { const p = document.querySelector('#p'); return p ? p.innerText : null })()", "para"],
  ["({ title: document.title }) // what page", '{\n  "title": "Shop"\n}'], ["document.querySelectorAll('script[async]').length", "0"], ["0 / 0", "NaN"], ["undefined", "(no return value)"],
  // What the refusal tells the agent to write instead.
  ["const li = document.querySelector('li'); [...document.querySelectorAll('.a')].includes(li)", "true"],
  ["let el = document.querySelector('li'); while (el && el.tagName !== 'BODY') el = el.parentElement; el.tagName", "BODY"],
  ["getComputedStyle(document.querySelector('.a'))['background-color']", "rgba(0, 0, 0, 0)"],
  ["const r = document.querySelector('#buy').getBoundingClientRect(); Object.keys({x: r.x, y: r.y, width: r.width, height: r.height}).length", "4"],
];

describe.skipIf(!browser)("the evaluate action in a real page", () => {
  let page: Page;
  let requests: string[] = [];
  beforeAll(async () => {
    page = await browser!.newPage();
    await page.route("**/*", (route) => {
      if (route.request().url() === URL_) return route.fulfill({ contentType: "text/html", body: HTML });
      requests.push(route.request().url());
      return route.fulfill({ body: "" });
    });
  });
  beforeEach(async () => { await page.goto(URL_); requests = []; });

  const routes: Record<string, (script: string) => Promise<string>> = {
    "external Chrome": (script) => inspectOnPage(page, "chromium", script),
    "in-app view": async (script) => {
      const cdp = await page.context().newCDPSession(page);
      const dbg = { isAttached: () => true, attach: () => {}, sendCommand: cdp.send.bind(cdp) as (m: string, p?: Record<string, unknown>) => Promise<unknown> };
      try { return await inspectScript(script, (expression) => inspectInView(dbg, expression, INSPECT_COMPUTE_MS)); } finally { await cdp.detach(); }
    },
  };
  const evaluate = (route: string, script: string) =>
    handleEvaluate({ getCurrentUrl: () => URL_, inspect: routes[route] } as unknown as BrowserBackend, { script }, { heldSecrets: async () => [] } as unknown as SecretBrowserOps);
  /** Everything the scripts above try to change. */
  const state = () => page.evaluate(`JSON.stringify([location.href, history.length, window.clicks, window.submitted, window.mark, document.activeElement.id,
    document.querySelector("#field").value, document.documentElement.outerHTML])`);

  describe.each(Object.keys(routes))("%s", (route) => {
    it.each(ACTS)("refuses, with the page untouched: %s", async (script) => {
      const before = await state();
      const result = await evaluate(route, script).catch((e: Error) => ({ isError: true, content: e.message }));
      await page.waitForTimeout(20);
      expect(await state()).toBe(before);
      expect(requests).toEqual([]);
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/inspection-only/);
    });

    it.each(READS)("reads: %s", async (script, value) => {
      const result = await evaluate(route, script);
      expect(result.content).toBe(value);
      expect(result.isError).toBeFalsy();
    });

    it("reports a script's own error, an endless one, and a value that cannot be returned", async () => {
      await expect(evaluate(route, "document.querySelector('#none').textContent")).rejects.toThrow(/the script threw: TypeError/);
      await expect(evaluate(route, "window")).rejects.toThrow(/cannot be returned/);
      await expect(evaluate(route, "while (true) {}")).rejects.toThrow(/ran longer than/);
    }, 30_000);
  });
});

describe("what the browser is asked", () => {
  const noEffects = expect.objectContaining({ throwOnSideEffect: true, returnByValue: true });

  it("always refuses side effects, on both routes", async () => {
    const send = vi.fn(async (_method: string, _params?: unknown) => ({ result: { value: "read" } }));
    const page = { context: () => ({ newCDPSession: async () => ({ send, detach: async () => {} }) }) } as unknown as Page;
    expect(await inspectOnPage(page, "chromium", "document.title")).toBe("read");
    expect(send.mock.calls).toEqual([["Runtime.evaluate", noEffects]]);

    const sendCommand = vi.fn(async (method: string, _params?: Record<string, unknown>) =>
      method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : method === "Page.createIsolatedWorld" ? { executionContextId: 7 } : { result: { value: 1 } });
    const attach = vi.fn();
    await inspectInView({ isAttached: () => false, attach, sendCommand }, "{1}", 5);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls.at(-1)).toEqual(["Runtime.evaluate", noEffects]);
    expect(sendCommand.mock.calls.at(-1)![1]).toMatchObject({ contextId: 7, timeout: 5 });
  });

  it("an async function never reaches the browser; the word elsewhere does", async () => {
    const run = vi.fn(async () => ({ result: { value: "ok" } }));
    for (const script of ["(async () => 1)()", "async function f() {}", "({ async*g() {} })", "({ async [x]() {} })", "f(...async () => 1)", "async\t(a) => a"]) {
      await expect(inspectScript(script, run)).rejects.toBeInstanceOf(InspectionRefused);
    }
    expect(run).not.toHaveBeenCalled();
    for (const script of ["document.scripts[0].async", "document.querySelector('script[async]')", "document.scripts[0].async === true"]) {
      expect(await inspectScript(script, run)).toBe("ok");
    }
  });

  it("Firefox and WebKit, which cannot enforce it, still refuse by spelling", async () => {
    const evaluate = vi.fn(async () => "title");
    const page = { evaluate } as unknown as Page;
    for (const engine of ["firefox", "webkit"] as const) {
      await expect(inspectOnPage(page, engine, CLICK)).rejects.toBeInstanceOf(InspectionRefused);
      expect(evaluate).not.toHaveBeenCalled();
      expect(await inspectOnPage(page, engine, "document.title")).toBe("title");
      evaluate.mockClear();
    }
  });

  it("the browser tool runs only its own fixed scripts unchecked", () => {
    const unchecked = fg.sync("src/tools/**/*.ts", { ignore: ["**/*.test.ts"] })
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\b(?:manager|backend|browser)\.evaluate\(([^)]*)\)/g)].map((m) => m[1]));
    expect(unchecked.sort()).toEqual(["LAYOUT_REPORT_SCRIPT", "PAGE_IMAGES_SCRIPT"]);
  });
});
