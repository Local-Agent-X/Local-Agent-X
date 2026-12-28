// The page access the secret tools need — the one seam where plaintext touches
// a live page.
//
// secret-fill / secret-capture used to take a concrete BrowserManager and drive
// its Playwright `Page` directly, which is why they were CDP-only: an in-app
// WebContentsView has no Page. That coupling was never about CDP being special;
// the tools need five narrow abilities, all of which both backends can do.
//
// Why not just call BrowserBackend.fill()/evaluate()? Because that contract is
// built to RETURN PAGE CONTENT to the model, and every part of it is wrong for a
// secret:
//   - fill() echoes the value back in its own error ("expected 'hunter2' got …")
//   - fill() returns the read-back `actual` across the process boundary
//   - evaluate() formats a result string for the LLM
// A secret must never make any of those trips. So the outcome type here carries
// NO value — there is no field to leak one through — and the fill verdict is
// computed inside the page, so the plaintext is never sent back over the bridge
// at all. That is strictly tighter than the CDP readback it replaces, which
// pulled the value back into Node to compare it.

import type { Page } from "playwright";
import { browserExec, browserInput } from "./bridge-client.js";
import type { ObservationRegistry } from "./observation.js";
import type { DurableRef } from "./observation-types.js";
import { resolutionScript } from "./in-app-resolve-scripts.js";
import { guardPagePress, guardScriptPress } from "./press-guard.js";
import { pressOnFocusScript } from "./payment-page-script.js";

/** What the target element actually is — read server-side, never from the LLM. */
export interface SecretElementDescriptor {
	found: boolean;
	tag: string;
	type: string;
	autocomplete: string;
}

/**
 * Result of writing a secret into a field. Deliberately value-free: callers
 * can act on the verdict but cannot echo, log, or return the plaintext,
 * because it isn't here.
 */
export type SecretFillOutcome =
	| { kind: "landed" }
	/** Wrote, but the field reads back "" (password/hidden) — can't confirm. */
	| { kind: "masked-unverifiable" }
	/** Wrote, and the field disagrees. Values withheld on purpose. */
	| { kind: "mismatch" }
	| { kind: "not-found" }
	| { kind: "not-fillable" }
	/** Nothing written: the page is no longer on the origin the fill was
	 *  approved for (it navigated between the approval and the write). */
	| { kind: "origin-changed" };

/** One of these is set; mirrors the capture tool's three strategies. */
export interface SecretReadTarget {
	selector?: string;
	textSelector?: string;
	attributeSelector?: string;
	attribute?: string;
}

export interface SecretBrowserOps {
	/** Origin of the live page, "" when there isn't one. */
	currentOrigin(): Promise<string>;
	describeElement(selector: string): Promise<SecretElementDescriptor>;
	/** Raw plaintext out of the page, or null when the element is missing. */
	readValue(target: SecretReadTarget): Promise<string | null>;
	/** Writes only while the page is still on `expectedOrigin` — the origin the
	 *  fill was approved for — judged in the page at the moment of the write. */
	fillValue(selector: string, value: string, expectedOrigin: string): Promise<SecretFillOutcome>;
	pressEnter(selector: string): Promise<void>;
	/** Plaintext the user can SEE: visible field values and code-like text, each
	 *  with a selector that reads it back. Host-side only — for the
	 *  secret-on-screen check; a value never goes into a result. */
	visibleValues(): Promise<VisibleValue[]>;
	/** What the page HOLDS and a script could read back: cookies, web storage,
	 *  password fields. Host-side only — for the evaluate result guard
	 *  (evaluate-held-secrets.ts); a value never goes into a result. */
	heldSecrets(): Promise<HeldSecret[]>;
	/** Mark the element a snapshot ref names (the backend's registry resolves
	 *  it, recovering a stale ref the way clicks do) and return a selector that
	 *  reaches it, or null when the ref is gone. */
	markRef(refId: number): Promise<string | null>;
}

/** The live ref behind a snapshot id, in the top document (the page scripts
 *  query the main document, not a frame's). */
function markableRef(registry: ObservationRegistry, refId: number): DurableRef | null {
	const ref = registry.recoverStaleRef(refId);
	return ref && ref.frameUrl === undefined ? ref : null;
}

/** The same resolution chain a fill by ref uses (stable id, role+name, xpath),
 *  marking the element it settles on. */
function markRefScript(ref: DurableRef): string {
	return resolutionScript(ref, "fill", ref.id);
}

const marked = (raw: unknown): boolean => !!raw && typeof raw === "object" && (raw as { found?: unknown }).found === true;

const refSelector = (id: number): string => `[data-lax-ref="${id}"]`;

export interface VisibleValue {
	value: string;
	/** Reads this value back through readValue: `selector` for a field (.value),
	 *  `textSelector` for an element's text. */
	selector: string;
	field: boolean;
	/** What the page calls a field (its label, aria-label, placeholder, name,
	 *  id); empty for text. */
	names: string[];
	/** The field sits in a dialog, where services show a new key once. */
	inDialog: boolean;
}

/** Visible, non-password field values and code-like text, capped. A password
 *  field paints as dots, so it cannot leak through a screenshot. */
export function visibleValuesScript(): string {
	return `(function(){
	var out = [];
	var seen = function(el){ var r = el.getBoundingClientRect(); var s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
	var path = function(el){
		if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
		var parts = [];
		for (var n = el; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
			var i = 1; for (var s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) i++;
			parts.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
		}
		return 'body > ' + parts.join(' > ');
	};
	var namesOf = function(f){
		var ids = (f.getAttribute('aria-labelledby') || '').split(' ').filter(Boolean);
		var n = [].concat(Array.prototype.map.call(f.labels || [], function(l){ return l.textContent; }),
			ids.map(function(id){ var e = document.getElementById(id); return e ? e.textContent : ''; }),
			[f.getAttribute('aria-label'), f.getAttribute('placeholder'), f.name, f.id]);
		return n.filter(Boolean).map(function(s){ return String(s).trim().slice(0, 80); });
	};
	var fields = document.querySelectorAll('input:not([type=password]):not([type=hidden]), textarea');
	for (var i = 0; i < fields.length && out.length < 200; i++) { var f = fields[i]; if (f.value && seen(f)) out.push({ value: String(f.value).slice(0, 4096), selector: path(f), field: true, names: namesOf(f), inDialog: !!f.closest('[role=dialog], [role=alertdialog], dialog, [aria-modal=true]') }); }
	var code = document.querySelectorAll('code, pre, kbd, samp, [role=dialog] span, [role=dialog] p');
	for (var j = 0; j < code.length && out.length < 400; j++) { var c = code[j]; var t = (c.textContent || '').trim(); if (t && seen(c)) out.push({ value: t.slice(0, 4096), selector: path(c), field: false, names: [], inDialog: false }); }
	return out;
})()`;
}

export interface HeldSecret {
	value: string;
	kind: "cookie" | "storage" | "password-field";
	/** The cookie's name, the storage key, or the field's name / id. */
	name: string;
}

/** Everything the page holds that a script could read and return: each
 *  cookie (raw and percent-decoded, so either rendering is recognised), each
 *  local/session storage entry, each password field's value. Capped.
 *
 *  Opening a store is inside the guard: on a sandboxed document (no
 *  allow-same-origin, as LAX serves a workspace page) `window.localStorage`
 *  itself throws, and read outside the try it failed every evaluate on the
 *  page (2026-11-17). A store the page cannot open holds nothing a script
 *  there could read. */
export function heldSecretsScript(): string {
	return `(function(){
	var out = [];
	var push = function(kind, name, value){ if (value && out.length < 400) out.push({ kind: kind, name: String(name).slice(0, 120), value: String(value).slice(0, 65536) }); };
	try {
		document.cookie.split(';').forEach(function(c){
			var i = c.indexOf('='); if (i <= 0) return;
			var name = c.slice(0, i).trim(), raw = c.slice(i + 1).trim();
			push('cookie', name, raw);
			try { var dec = decodeURIComponent(raw); if (dec !== raw) push('cookie', name, dec); } catch (e) {}
		});
	} catch (e) {}
	['localStorage', 'sessionStorage'].forEach(function(name){
		try { var store = window[name]; for (var i = 0; i < store.length; i++) { var k = store.key(i); push('storage', k, store.getItem(k)); } } catch (e) {}
	});
	var pw = document.querySelectorAll('input[type=password]');
	for (var j = 0; j < pw.length; j++) push('password-field', pw[j].name || pw[j].id || 'password', pw[j].value);
	return out;
})()`;
}

const HELD_KINDS = new Set(["cookie", "storage", "password-field"]);

function asHeldSecrets(raw: unknown): HeldSecret[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((v): v is HeldSecret => !!v && typeof v === "object"
		&& typeof (v as HeldSecret).value === "string" && typeof (v as HeldSecret).name === "string"
		&& HELD_KINDS.has((v as HeldSecret).kind));
}

function asVisibleValues(raw: unknown): VisibleValue[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((v): v is VisibleValue => !!v && typeof v === "object"
		&& typeof (v as VisibleValue).value === "string" && typeof (v as VisibleValue).selector === "string"
		&& typeof (v as VisibleValue).field === "boolean" && Array.isArray((v as VisibleValue).names)
		&& typeof (v as VisibleValue).inDialog === "boolean");
}

// ── Page scripts, shared by both backends ──
// Identical DOM code either way: CDP hands it to page.evaluate, the in-app path
// hands it to browserExec for the view's isolated world.

export function describeElementScript(selector: string): string {
	return `(function(sel){
	var el = document.querySelector(sel);
	if (!el) return { found: false, tag: '', type: '', autocomplete: '' };
	return {
		found: true,
		tag: (el.tagName || '').toLowerCase(),
		type: (el.getAttribute('type') || '').toLowerCase(),
		autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
	};
})(${JSON.stringify(selector)})`;
}

export function readValueScript(target: SecretReadTarget): string {
	const args = JSON.stringify({
		sel: target.selector || null,
		textSel: target.textSelector || null,
		attrSel: target.attributeSelector || null,
		attr: target.attribute || null,
	});
	return `(function(a){
	var s = a.sel || a.textSel || a.attrSel;
	var el = document.querySelector(s);
	if (!el) return null;
	if (a.sel) {
		if (el.value !== undefined && el.value !== null) return String(el.value);
		return el.textContent || '';
	}
	if (a.textSel) return el.textContent || '';
	if (a.attrSel && a.attr) return el.getAttribute(a.attr) || '';
	return null;
})(${args})`;
}

/**
 * Writes the value and decides the verdict IN THE PAGE, returning only the
 * verdict. The plaintext goes in and never comes back — no readback crosses the
 * process boundary, so nothing downstream can accidentally surface it.
 */
export function fillSecretScript(selector: string, value: string, expectedOrigin: string): string {
	const sel = JSON.stringify(selector);
	const val = JSON.stringify(value);
	const origin = JSON.stringify(expectedOrigin);
	// The origin check and the write are one script: the approval above was
	// for the origin the page showed then, and a navigation while the user was
	// answering must not land the value on whatever origin the page is on now.
	return `(function(){
	if (location.origin !== ${origin}) return { kind: "origin-changed" };
	var el = document.querySelector(${sel});
	if (!el) return { kind: "not-found" };
	if (!("value" in el)) return { kind: "not-fillable" };
	var type = ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
	try { el.focus(); } catch (e) {}
	// React (>=16) tracks the value on the element instance, so a plain
	// el.value assignment gets deduped by its value tracker and onChange never
	// fires — the field looks filled but the framework state stays empty. Write
	// through the prototype's native setter to defeat the tracker.
	var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
		: el instanceof HTMLInputElement ? HTMLInputElement.prototype
		: null;
	var desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
	if (desc && desc.set) { desc.set.call(el, ${val}); } else { el.value = ${val}; }
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	if (el.value === ${val}) return { kind: "landed" };
	if (el.value === "" && (type === "password" || type === "hidden")) return { kind: "masked-unverifiable" };
	return { kind: "mismatch" };
})()`;
}

const FILL_OUTCOMES = new Set(["landed", "masked-unverifiable", "mismatch", "not-found", "not-fillable", "origin-changed"]);

/** Trust nothing coming back from a page. An unrecognized shape is a mismatch
 *  (the fail-closed direction: the caller reports "did not land"). */
export function asFillOutcome(raw: unknown): SecretFillOutcome {
	const kind = (raw as { kind?: unknown } | null)?.kind;
	if (typeof kind === "string" && FILL_OUTCOMES.has(kind)) return { kind } as SecretFillOutcome;
	return { kind: "mismatch" };
}

export function asElementDescriptor(raw: unknown): SecretElementDescriptor {
	const r = (raw ?? {}) as Partial<SecretElementDescriptor>;
	return {
		found: Boolean(r.found),
		tag: String(r.tag ?? ""),
		type: String(r.type ?? ""),
		autocomplete: String(r.autocomplete ?? ""),
	};
}

function originOf(url: string): string {
	try { return new URL(url).origin; } catch { return ""; }
}

// ── CDP backend ──

export function createCdpSecretOps(getPage: () => Promise<Page>, getRegistry: () => ObservationRegistry): SecretBrowserOps {
	return {
		async markRef(refId) {
			const ref = markableRef(getRegistry(), refId);
			return ref && marked(await (await getPage()).evaluate(markRefScript(ref))) ? refSelector(ref.id) : null;
		},
		async currentOrigin() {
			return originOf((await getPage()).url());
		},
		async describeElement(selector) {
			return asElementDescriptor(await (await getPage()).evaluate(describeElementScript(selector)));
		},
		async readValue(target) {
			const raw = await (await getPage()).evaluate(readValueScript(target));
			return typeof raw === "string" ? raw : null;
		},
		async fillValue(selector, value, expectedOrigin) {
			// Runs the same in-page verdict script as the in-app path rather than
			// page.fill + inputValue: one behavior to reason about, and the value
			// stops at the page boundary instead of being pulled back to compare.
			return asFillOutcome(await (await getPage()).evaluate(fillSecretScript(selector, value, expectedOrigin)));
		},
		async pressEnter(selector) {
			const page = await getPage();
			await page.locator(selector).focus();
			await guardPagePress(page, pressOnFocusScript("enter"));
			await page.locator(selector).press("Enter");
		},
		async visibleValues() {
			return asVisibleValues(await (await getPage()).evaluate(visibleValuesScript()));
		},
		async heldSecrets() {
			return asHeldSecrets(await (await getPage()).evaluate(heldSecretsScript()));
		},
	};
}

// ── In-app backend ──

export interface InAppSecretDeps {
	/** Resolved at CALL time: the backend's ACTIVE tab can change between ops
	 *  (switch_tab), and a secret must always land in the tab the agent is on. */
	viewId: () => string;
	/** Mount the view if it isn't already — the backend's lazy create. */
	ensureView: () => Promise<void>;
	/** The active tab's observation registry: what a snapshot ref names. */
	registry: () => ObservationRegistry;
}

export function createInAppSecretOps(deps: InAppSecretDeps): SecretBrowserOps {
	const exec = async (script: string): Promise<unknown> => {
		await deps.ensureView();
		return browserExec(deps.viewId(), script);
	};
	return {
		async markRef(refId) {
			const ref = markableRef(deps.registry(), refId);
			return ref && marked(await exec(markRefScript(ref))) ? refSelector(ref.id) : null;
		},
		async currentOrigin() {
			const raw = await exec("location.href");
			return typeof raw === "string" ? originOf(raw) : "";
		},
		async describeElement(selector) {
			return asElementDescriptor(await exec(describeElementScript(selector)));
		},
		async readValue(target) {
			const raw = await exec(readValueScript(target));
			return typeof raw === "string" ? raw : null;
		},
		async fillValue(selector, value, expectedOrigin) {
			return asFillOutcome(await exec(fillSecretScript(selector, value, expectedOrigin)));
		},
		async pressEnter(selector) {
			// Real key events, not a synthetic KeyboardEvent: login forms routinely
			// gate submit on a trusted keypress, and an isolated-world dispatch
			// carries isTrusted=false. fillSecretScript already focused the field;
			// re-focus so a stray click between the two calls can't send Enter
			// somewhere else.
			await exec(`(function(){ var el = document.querySelector(${JSON.stringify(selector)}); if (el && el.focus) el.focus(); })()`);
			await deps.ensureView();
			await guardScriptPress(pressOnFocusScript("enter"), exec);
			// One resolution for the whole key sequence — all three events must
			// hit the SAME view even if the active tab changes mid-flight.
			const viewId = deps.viewId();
			await browserInput(viewId, { type: "keyDown", keyCode: "Enter" });
			await browserInput(viewId, { type: "char", keyCode: "Enter" });
			await browserInput(viewId, { type: "keyUp", keyCode: "Enter" });
		},
		async visibleValues() {
			return asVisibleValues(await exec(visibleValuesScript()));
		},
		async heldSecrets() {
			return asHeldSecrets(await exec(heldSecretsScript()));
		},
	};
}
