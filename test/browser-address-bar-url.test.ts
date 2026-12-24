// @vitest-environment happy-dom
// What the pane's address bar sends for what the user typed, and that Enter
// always sends it as a typed address (browser-typed-address.test.ts covers what
// that earns). Runs the real browser-tab.js on a stubbed preload bridge.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/browser-tab.js"), "utf8");

const bridge = { navigate: vi.fn(), navigateTyped: vi.fn(), setVisible: vi.fn(), onNavState: vi.fn(), getNavState: async () => null };

function typeAndEnter(text: string) {
  const input = document.getElementById("browser-url-input") as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

beforeEach(() => {
  document.body.innerHTML = `<input id="browser-url-input" type="text">`;
  vi.clearAllMocks();
  (window as unknown as { desktop: unknown }).desktop = { browser: bridge };
  new Function(source)();
});

const same = (text: string): [string, string] => [text, text];

const rows: Record<string, Array<[typed: string, sent: string]>> = {
  "an address on this machine opens over http": [
    ["localhost:3000", "http://localhost:3000"],
    ["localhost", "http://localhost"],
    ["LocalHost:3000", "http://LocalHost:3000"],
    ["localhost:3000/a?b=1#c", "http://localhost:3000/a?b=1#c"],
    ["localhost:3000/@evil.com", "http://localhost:3000/@evil.com"],
    ["127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["127.8.9.1", "http://127.8.9.1"],
    ["[::1]:8080", "http://[::1]:8080"],
    ["app.localhost:5173", "http://app.localhost:5173"],
  ],
  "any other site opens over https": [
    ["example.com", "https://example.com"],
    ["example.com:8443", "https://example.com:8443"],
    ["example.com:8443/a?b=1#c", "https://example.com:8443/a?b=1#c"],
    ["8.8.8.8", "https://8.8.8.8"],
    ["router:8080", "https://router:8080"],
    ["router:8080/setup", "https://router:8080/setup"],
    ["192.168.1.1", "https://192.168.1.1"],
    ["192.168.1.1:8080", "https://192.168.1.1:8080"],
    ["10.0.0.5", "https://10.0.0.5"],
    ["172.16.0.1", "https://172.16.0.1"],
    ["localhost.evil.com:3000", "https://localhost.evil.com:3000"],
    ["evillocalhost.com", "https://evillocalhost.com"],
    ["127.0.0.1.evil.com", "https://127.0.0.1.evil.com"],
  ],
  "a scheme the user typed is sent as typed": [
    same("http://example.com"),
    same("https://localhost:3000"),
    same("https://192.168.1.1"),
    same("about:blank"),
    same("file:///C:/x.html"),
    same("mailto:a@b.c"),
    same("view-source:https://x.y"),
    same("foo:bar"),
    same("tel:911"),
    same("TEL:911"),
    same("sms:12345"),
    same("mailto:123"),
  ],
  "a name before an @ is never the host": [
    same("localhost:3000@evil.com"),
    same("user:pass@evil.com"),
    same("user:1234@evil.com"),
    ["127.0.0.1:3000@evil.com", "https://127.0.0.1:3000@evil.com"],
    ["localhost@evil.com", "https://localhost@evil.com"],
  ],
  "text that is no address is sent as before": [
    ["hello world", "https://hello world"],
    ["localhost is down", "https://localhost is down"],
    ["weather", "https://weather"],
    same("localhost:3000 is down"),
    same("localhost:99999"),
  ],
};

describe.each(Object.entries(rows))("address bar: %s", (_name, cases) => {
  it.each(cases)("%s -> %s", (typed, sent) => {
    typeAndEnter(typed);
    expect(bridge.navigateTyped.mock.calls).toEqual([[sent]]);
    expect(bridge.navigate).not.toHaveBeenCalled();
    expect((document.getElementById("browser-url-input") as HTMLInputElement).value).toBe(sent);
  });
});
