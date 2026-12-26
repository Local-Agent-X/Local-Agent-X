// @vitest-environment happy-dom
// A link address may hold parentheses: a Wikipedia page (Alien_(film)), a
// second download (Report (1).docx). Cut at the first closing one, the link
// opened a page or file that does not exist. These tests run the real md()
// (public/js/shared-md.js) and read the address back from the DOM.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");

const agentLookup = Promise.resolve({ ok: true, json: () => ({ origin: "http://127.0.0.1:9", filesLinkToken: "ft-cap" }) });
const { md, agentReady } = new Function(
	"AUTH_TOKEN", "fetch",
	`${read("shared-escape.js")}\n${read("shared-md.js")}\nreturn { md, agentReady: laxAgentReady };`,
)("tok", () => agentLookup) as { md: (s: string) => string; agentReady: Promise<void> };
await agentReady;

function render(markdown: string) {
	const div = document.createElement("div");
	div.innerHTML = md(markdown);
	return div;
}

// The addresses drawn, and every word on the page.
function drawn(markdown: string) {
	const div = render(markdown);
	return {
		hrefs: [...div.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		text: div.textContent,
	};
}

const WIKI = "https://en.wikipedia.org/wiki/Alien_(film)";

describe("a markdown link's address holds balanced parentheses", () => {
	it.each([
		["a wiki page", `[Alien](${WIKI})`, WIKI, "Alien"],
		["nested parentheses", "[a](https://x.test/b(c(d)e)f)", "https://x.test/b(c(d)e)f", "a"],
		["four levels", "[a](https://x.test/(1(2(3(4)))))", "https://x.test/(1(2(3(4))))", "a"],
		["several groups", "[a](https://x.test/(b)-(c)/d)", "https://x.test/(b)-(c)/d", "a"],
		["a link inside a parenthesis", `(see [Alien](${WIKI}))`, WIKI, "(see Alien)"],
		["sentence punctuation after the parenthesis", `[Alien](${WIKI}.)`, WIKI, "Alien"],
	])("%s", (_name, markdown, href, text) => {
		expect(drawn(markdown)).toEqual({ hrefs: [href], text });
	});

	it("a short relative address is captured whole too", () => {
		// No scheme and no document type: the sanitiser answers '#', as for [a](b).
		expect(drawn("[a](b(c(d)e)f)")).toEqual({ hrefs: ["#"], text: "a" });
	});

	it("an unbalanced closing parenthesis ends the address", () => {
		expect(drawn("[a](b)c)")).toEqual({ hrefs: ["#"], text: "ac)" });
		expect(drawn("[a](https://x.test/b)c)")).toEqual({ hrefs: ["https://x.test/b"], text: "ac)" });
	});

	it("an opening parenthesis that never closes leaves the link as it was", () => {
		expect(drawn("[a](https://x.test/(b) then")).toEqual({ hrefs: ["https://x.test/(b"], text: "a then" });
		// A closing one in a later paragraph is not this address's.
		expect(drawn("[a](https://x.test/(b) then\n\n1) next").hrefs).toEqual(["https://x.test/(b"]);
	});

	it("a file link is the same link as one with a plain name", () => {
		const attributes = (markdown: string) => {
			const div = render(markdown);
			const a = div.querySelector("a")!;
			expect(div.textContent).toBe(a.textContent);
			return Object.fromEntries(a.getAttributeNames().map((n) => [n, a.getAttribute(n)]));
		};
		const plain = attributes("[Report](workspace/Report.docx)");
		const numbered = attributes("[Report](workspace/Report (1).docx)");
		expect(plain.href).toBe("/files/Report.docx?ft=ft-cap");
		expect(numbered).toEqual({ ...plain, href: "/files/Report%20(1).docx?ft=ft-cap" });
		expect(attributes("[Report](Report (1).docx)").href).toBe("/files/Report%20(1).docx?ft=ft-cap");
	});

	it("a program with parentheses in its name is still shown as a program", () => {
		const a = render("[report](workspace/run (1).cmd)").querySelector("a")!;
		expect(a.firstChild?.textContent).toBe("run (1).cmd");
		expect(a.querySelector(".link-program-badge")).not.toBeNull();
	});

	it("an image", () => {
		const div = render("![alt](pic (1).png)");
		expect(div.querySelector("img")?.getAttribute("src")).toBe("/files/pic%20(1).png?ft=ft-cap");
		expect(div.querySelector("img")?.getAttribute("alt")).toBe("alt");
		expect(div.textContent).toBe("");
	});

	it("an address in angle brackets is taken whole", () => {
		expect(drawn("[x](<workspace/Report (1).docx>)")).toEqual({ hrefs: ["/files/Report%20(1).docx?ft=ft-cap"], text: "x" });
		expect(drawn("[x](<https://x.test/a)b>)")).toEqual({ hrefs: ["https://x.test/a)b"], text: "x" });
		expect(render("![x](<pic (1).png>)").querySelector("img")?.getAttribute("src")).toBe("/files/pic%20(1).png?ft=ft-cap");
	});

	it("inside a table cell and a list item", () => {
		const table = render(`| Film | Year |\n|---|---|\n| [Alien](${WIKI}) | 1979 |`);
		const cells = [...table.querySelectorAll("td")];
		expect(cells.map((c) => c.textContent)).toEqual(["Alien", "1979"]);
		expect(cells[0].querySelector("a")?.getAttribute("href")).toBe(WIKI);
		const item = render(`- [Alien](${WIKI})\n- ${WIKI}`);
		expect([...item.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Alien", WIKI]);
		expect([...item.querySelectorAll("li a")].map((a) => a.getAttribute("href"))).toEqual([WIKI, WIKI]);
	});
});

describe("a bare address keeps a closing parenthesis only when it balances one inside", () => {
	it.each([
		["a wiki page", WIKI, WIKI, WIKI],
		["a sentence in parentheses", "(see https://example.com/a)", "https://example.com/a", "(see https://example.com/a)"],
		["a wiki page in parentheses", `(see ${WIKI})`, WIKI, `(see ${WIKI})`],
		["one closing too many", "https://example.com/a(b)c).", "https://example.com/a(b)c", "https://example.com/a(b)c)."],
		["an opening that never closes", "https://example.com/a(b then", "https://example.com/a(b", "https://example.com/a(b then"],
		["bold", `**${WIKI}**`, WIKI, WIKI],
	])("%s", (_name, markdown, href, text) => {
		expect(drawn(markdown)).toEqual({ hrefs: [href], text });
	});

	it("trailing punctuation stays text", () => {
		for (const mark of [".", ",", ";", ":", "!", "?", "?!"]) {
			expect(drawn(`${WIKI}${mark} ok`)).toEqual({ hrefs: [WIKI], text: `${WIKI}${mark} ok` });
			expect(drawn(`https://example.com/a${mark} ok`)).toEqual({ hrefs: ["https://example.com/a"], text: `https://example.com/a${mark} ok` });
		}
	});
});

describe("an address with parentheses is as inert as one without", () => {
	it.each([
		["a javascript: address", "[x](javascript:alert(1))", "[x](javascript:alert)"],
		["a javascript: address in angle brackets", "[x](<javascript:alert(1)>)", "[x](javascript:alert)"],
		["a data: page", "[x](data:text/html,(1))", "[x](data:text/html,1)"],
		["a javascript: image", "![x](javascript:alert(1))", "![x](javascript:alert)"],
		["a data: page as an image", "![x](data:text/html,(1))", "![x](data:text/html,1)"],
	])("%s is '#'", (_name, hostile, plain) => {
		expect(md(hostile)).toBe(md(plain));
		expect(render(hostile).querySelector("a, img")!.getAttribute(hostile[0] === "!" ? "src" : "href")).toBe("#");
	});

	it.each([
		'[x](https://a/" onmouseover="alert(1))',
		"[x](https://a/' onmouseover='alert(1))",
		"[x](https://a/<img src=x onerror=1>)",
		"[x](https://a/(<img src=x onerror=alert(1)>))",
		'[x](<https://a/" onmouseover="alert(1)>)',
		'[x](workspace/a (1)" style="position:fixed" onclick="alert(1).docx)',
		'[x](/files/a(1)" style="position:fixed)',
	])("%s adds no attribute and no element", (markdown) => {
		const div = render(markdown);
		const links = [...div.querySelectorAll("a")];
		expect(links).toHaveLength(1);
		expect(div.querySelectorAll("img, [style], [onclick], [onmouseover], [onerror]")).toHaveLength(0);
		for (const name of links[0].getAttributeNames()) expect(["href", "target", "rel", "class"]).toContain(name);
		expect(links[0].getAttribute("href")).toMatch(/^https:\/\/a\/[^"'<>]*$|^\/files\/a/);
	});

	it("an image cannot gain a handler or a style", () => {
		// A web picture is written as a link (web-pictures.js shows the saved copy).
		const web = render('![x](https://a/(1)" style="position:fixed" onerror="alert(1).png)');
		expect(web.querySelectorAll("img, [style], [onerror]")).toHaveLength(0);
		expect(web.querySelector("a.web-picture")!.getAttributeNames().sort()).toEqual(["class", "href", "rel", "target"]);
		const img = render('![x](data:image/png;base64,AAAA" style="position:fixed" onerror="alert(1))').querySelector("img");
		expect(img!.getAttributeNames().sort()).toEqual(["alt", "class", "src"]);
	});

	it("an image drawn inside an address is never restored as markup there", () => {
		const div = render("[x](https://a/(b)![y](https://z/(1).png style=position:fixed))");
		expect(div.querySelectorAll("a")).toHaveLength(1);
		expect(div.querySelectorAll("img, [style]")).toHaveLength(0);
	});
});

describe("an address that never closes costs no more than its length", () => {
	const n = 100_000;
	const inputs: Record<string, string> = {
		"opening parentheses": "[a](" + "(".repeat(n),
		"pairs with no final close": "[a](" + "()".repeat(n / 2),
		"three deep, then pairs": "[a](" + "(((" + "()".repeat(n / 2),
		"three deep, then text": "[a](" + "(((" + "a".repeat(n),
		"a bare address of opening parentheses": "https://a/" + "(".repeat(n),
		"a bare address of pairs left open": "https://a/(((" + "()".repeat(n / 2),
	};
	// A pattern that retries its groups needs minutes at this size, not seconds.
	it.each(Object.keys(inputs))("%s", (name) => {
		const start = performance.now();
		md(inputs[name]);
		expect(performance.now() - start).toBeLessThan(3000);
	});
});
