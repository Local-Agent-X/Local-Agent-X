// The server can refuse any Missions action (a 4xx/5xx with { error }), and
// apiPost hands that body back like any other reply. These tests run the real
// missions scripts on the page's own markup against a scripted server: a refused
// action says why, in the alert the edit form uses, and changes nothing the user
// typed or the page shows.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const html = readFileSync(join(publicDir, "app.html"), "utf8");
const missionsMarkup = html.slice(html.indexOf('<div id="page-missions"'), html.indexOf('<div id="page-apps"'));
const scripts = ["shared-escape", "shared-api", "provider-registry", "cron", "cron-schedule-picker", "cron-detail", "cron-actions", "cron-secret-plan"]
	.map((name) => readFileSync(join(publicDir, "js", `${name}.js`), "utf8"));

type Answer = () => Promise<Response>;
const reply = (status: number, body: unknown): Answer => async () => new Response(JSON.stringify(body), { status });
const offline: Answer = async () => { throw new TypeError("Failed to fetch"); };

const TOO_LONG = "Cron job prompt too long (max 5000 characters)";
const NOT_FOUND = reply(404, { error: "Job not found" });
const job = (id: string, extra = {}) => ({
	id, name: `Job ${id}`, schedule: "0 9 * * *", prompt: "Do it", enabled: true, createdAt: "2026-01-01T00:00:00.000Z",
	lastStatus: "failed", lastErrorMessage: "boom", ...extra,
});

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

async function mount() {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	w.document.body.innerHTML = missionsMarkup;
	const alerts: string[] = [];
	const requests: Array<{ call: string; body: unknown }> = [];
	const answers: Record<string, Answer> = {
		"GET /api/cron": reply(200, { missions: [job("a"), job("b")], settings: {} }),
		"GET /api/providers/registry": reply(200, { providers: [] }),
		"GET /api/providers": reply(200, { providers: [] }),
		"GET /api/secrets": reply(200, []),
	};
	Object.assign(w, {
		API: "", AUTH_TOKEN: "t", setInterval: () => 0,
		alert: (text: string) => { alerts.push(text); },
		confirm: () => true,
		fetch: (url: string, init: { method?: string; body?: string } = {}) => {
			const call = `${init.method ?? "GET"} ${url}`;
			requests.push({ call, body: init.body ? JSON.parse(init.body) : undefined });
			const answer = answers[call];
			if (answer) return answer();
			if (call.startsWith("GET ") || url === "/api/cron/parse-schedule") return reply(200, {})();
			throw new Error(`unexpected request: ${call}`);
		},
	});
	// One eval: the scripts share cron.js's top-level `let` state, as they do on the page.
	w.eval(`${scripts.join("\n")}\nwindow.missionsState = () => ({ cronJobs, selectedJob, stopping: [...cronStopping] });`);
	const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0)); };
	const run = async (code: string) => { await w.eval(code); await settle(); };
	const el = (id: string) => w.document.getElementById(id) as unknown as HTMLInputElement;
	await run("loadCronJobs()");
	return {
		alerts, answers, settle, run, el, doc: w.document,
		sent: (call: string) => requests.filter((r) => r.call === call),
		state: () => w.eval("missionsState()") as { cronJobs: Array<ReturnType<typeof job>>; selectedJob: (ReturnType<typeof job> & { lastRun?: string }) | null; stopping: string[] },
		createButton: () => Array.from(w.document.querySelectorAll("#mission-modal-overlay button"))
			.find((b) => b.textContent === "Schedule Mission") as unknown as HTMLButtonElement,
		modalOpen: () => el("mission-modal-overlay").classList.contains("visible"),
	};
}

async function mountWithFilledForm() {
	const page = await mount();
	await page.run("openMissionModal()");
	page.el("new-cron-name").value = "Morning report";
	page.el("new-cron-prompt").value = "Summarize my mail";
	(page.doc.querySelector('#new-cron-profile input[value="Power"]') as HTMLInputElement).checked = true;
	page.el("new-cron-signed-in-browser").checked = true;
	return page;
}
type Page = Awaited<ReturnType<typeof mountWithFilledForm>>;

function expectFormKept(page: Page) {
	expect(page.modalOpen()).toBe(true);
	expect(page.el("new-cron-name").value).toBe("Morning report");
	expect(page.el("new-cron-prompt").value).toBe("Summarize my mail");
	expect((page.doc.querySelector("#new-cron-profile input:checked") as HTMLInputElement).value).toBe("Power");
	expect(page.el("new-cron-signed-in-browser").checked).toBe(true);
	expect(page.createButton().disabled).toBe(false);
	expect(page.state().cronJobs.map((j) => j.id)).toEqual(["a", "b"]);
}

describe("creating a mission", () => {
	it("says why the server refused it, keeps the form, and can be tried again", async () => {
		const page = await mountWithFilledForm();
		page.answers["POST /api/cron"] = reply(400, { error: TOO_LONG });
		page.createButton().click();
		await page.settle();
		expect(page.alerts).toEqual([`Failed to create mission: ${TOO_LONG}`]);
		expectFormKept(page);

		page.answers["POST /api/cron"] = reply(200, { ok: true, job: job("new") });
		page.createButton().click();
		await page.settle();
		expect(page.sent("POST /api/cron")).toHaveLength(2);
		expect(page.modalOpen()).toBe(false);
	});

	it("shows a reason holding markup as text", async () => {
		const page = await mountWithFilledForm();
		const reason = 'Invalid profile "<img src=x onerror=1>"';
		page.answers["POST /api/cron"] = reply(400, { error: reason });
		page.createButton().click();
		await page.settle();
		expect(page.alerts).toEqual([`Failed to create mission: ${reason}`]);
		expect(page.doc.querySelector("img")).toBeNull();
		expectFormKept(page);
	});

	it("says it was not created when the server cannot be reached", async () => {
		const page = await mountWithFilledForm();
		page.answers["POST /api/cron"] = offline;
		page.createButton().click();
		await page.settle();
		expect(page.alerts).toEqual(["Failed to create mission: Failed to fetch"]);
		expectFormKept(page);
	});

	it("sends one request for two quick clicks", async () => {
		const page = await mountWithFilledForm();
		page.answers["POST /api/cron"] = reply(200, { ok: true, job: job("new") });
		page.createButton().click();
		page.createButton().click();
		await page.settle();
		expect(page.sent("POST /api/cron")).toHaveLength(1);
		expect(page.state().cronJobs.map((j) => j.id)).toEqual(["a", "b", "new"]);
	});

	it("leaves the button usable when the schedule cannot be read", async () => {
		const page = await mountWithFilledForm();
		await page.run(`SchedulePicker.mount(document.getElementById('new-cron-sched-picker'), { schedule: 'whenever' })`);
		page.createButton().click();
		await page.settle();
		expect(page.alerts).toEqual(["Couldn't understand that schedule. Try the picker or rephrase it."]);
		expect(page.sent("POST /api/cron")).toHaveLength(0);
		expectFormKept(page);
	});

	it("on success closes the window, clears the text, lists the mission and opens it", async () => {
		const page = await mountWithFilledForm();
		page.answers["POST /api/cron"] = reply(200, { ok: true, job: job("new") });
		page.createButton().click();
		await page.settle();
		expect(page.sent("POST /api/cron")[0].body).toMatchObject({
			name: "Morning report", prompt: "Summarize my mail", schedule: "0 9 * * *", profile: "Power", useSignedInBrowser: true,
		});
		expect(page.alerts).toEqual([]);
		expect(page.modalOpen()).toBe(false);
		expect(page.el("new-cron-name").value).toBe("");
		expect(page.el("new-cron-prompt").value).toBe("");
		expect(page.doc.querySelectorAll("#cron-list .drill-row")).toHaveLength(3);
		expect(page.state().selectedJob?.id).toBe("new");
		expect(page.el("cron-detail-name").textContent).toBe("Job new");
		expect(page.sent("GET /api/cron")).toHaveLength(1);
		expect(page.createButton().disabled).toBe(false);
	});
});

describe("a refused action on an existing mission says why", () => {
	const refusals: Array<[string, string, string, string]> = [
		["pause/resume in the detail view", "toggleCronJob()", "POST /api/cron/a/toggle", "Failed: Job not found"],
		["pause/resume on a row", "toggleCronById('a')", "POST /api/cron/a/toggle", "Failed: Job not found"],
		["run now in the detail view", "runCronJobNow()", "POST /api/cron/a/run", "Failed: Job not found"],
		["run now on a row", "runCronById('a')", "POST /api/cron/a/run", "Failed: Job not found"],
		["stop", "cancelCronRun()", "POST /api/cron/a/cancel", "Cancel failed: Job not found"],
		["clear error", "clearCronError()", "POST /api/cron/a/clear-error", "Failed: Job not found"],
		["clear sign-ins", "clearCronSignIns()", "POST /api/cron/a/clear-sign-ins", "Failed to clear sign-ins: Job not found"],
	];
	it.each(refusals)("%s", async (_name, code, call, message) => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		page.answers[call] = NOT_FOUND;
		await page.run(code);
		expect(page.sent(call)).toHaveLength(1);
		expect(page.alerts).toEqual([message]);
		expect(page.state().selectedJob?.lastRun).toBeUndefined();
		expect(page.state().stopping).toEqual([]);
	});

	it("delete, and the mission stays listed and open", async () => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		page.answers["DELETE /api/cron/a"] = reply(429, { error: "Rate limit exceeded." });
		await page.run("deleteCronJob()");
		expect(page.alerts).toEqual(["Failed: Rate limit exceeded."]);
		expect(page.state().cronJobs.map((j) => j.id)).toEqual(["a", "b"]);
		expect(page.state().selectedJob?.id).toBe("a");
	});

	it("save of an edit, and the edit form stays open", async () => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		await page.run("editCronJob()");
		page.el("cron-edit-name").value = "Renamed";
		page.answers["PATCH /api/cron/a"] = reply(400, { error: "Invalid profile" });
		await page.run("saveCronJobEdits()");
		expect(page.alerts).toEqual(["Save failed: Invalid profile"]);
		expect(page.el("cron-edit-form").style.display).toBe("");
		expect(page.el("cron-edit-name").value).toBe("Renamed");
	});
});

describe("an accepted action on an existing mission stays quiet", () => {
	const accepted: Array<[string, string, unknown]> = [
		["toggleCronJob()", "POST /api/cron/a/toggle", { ok: true, job: job("a", { enabled: false }) }],
		["toggleCronById('a')", "POST /api/cron/a/toggle", { ok: true, job: job("a", { enabled: false }) }],
		["runCronJobNow()", "POST /api/cron/a/run", { ok: true, message: 'Job "Job a" triggered' }],
		["runCronById('a')", "POST /api/cron/a/run", { ok: true, message: 'Job "Job a" triggered' }],
		["cancelCronRun()", "POST /api/cron/a/cancel", { ok: true, cancelled: true }],
		["cancelCronRunById('a')", "POST /api/cron/a/cancel", { ok: true, cancelled: false }],
		["clearCronError()", "POST /api/cron/a/clear-error", { ok: true, job: job("a") }],
	];
	it.each(accepted)("%s", async (code, call, body) => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		page.answers[call] = reply(200, body);
		await page.run(code);
		expect(page.sent(call)).toHaveLength(1);
		expect(page.alerts).toEqual([]);
		expect(page.state().selectedJob?.id).toBe("a");
	});

	it("delete removes the mission from the list", async () => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		page.answers["DELETE /api/cron/a"] = reply(200, { ok: true, deleted: true });
		await page.run("deleteCronJob()");
		expect(page.alerts).toEqual([]);
		expect(page.state().cronJobs.map((j) => j.id)).toEqual(["b"]);
		expect(page.state().selectedJob).toBeNull();
	});
});

describe("the open mission changes while a request is out", () => {
	const OK = { ok: true, job: job("a") };
	const actions: Array<[string, string, string, unknown]> = [
		["delete", "deleteCronJob()", "DELETE /api/cron/a", { ok: true, deleted: true }],
		["pause/resume", "toggleCronJob()", "POST /api/cron/a/toggle", OK],
		["run now", "runCronJobNow()", "POST /api/cron/a/run", { ok: true, message: 'Job "Job a" triggered' }],
		["save of an edit", "saveCronJobEdits()", "PATCH /api/cron/a", OK],
	];
	/** Starts `code` on mission a and holds the reply to `call`. */
	async function start(code: string, call: string, body: unknown) {
		const page = await mount();
		await page.run("selectCronJob('a')");
		if (call.startsWith("PATCH")) await page.run("editCronJob()");
		let send = () => {};
		page.answers[call] = () => new Promise((done) => { send = () => done(new Response(JSON.stringify(body), { status: 200 })); });
		await page.run(`void ${code}`);
		expect(page.sent(call)).toHaveLength(1);
		return { page, answer: async () => { send(); await page.settle(); } };
	}

	it.each(actions)("%s: the missions frame says it is gone, then the success reply raises no alert", async (_name, code, call, body) => {
		const { page, answer } = await start(code, call, body);
		page.answers["GET /api/cron"] = reply(200, { missions: [job("b")], settings: {} });
		await page.run("refreshSelectedCronJob()");
		expect(page.state().selectedJob).toBeNull();
		await answer();
		expect(page.alerts).toEqual([]);
		expect(page.state().cronJobs.map((j) => j.id)).toEqual(["b"]);
		expect(page.state().selectedJob).toBeNull();
		expect(page.el("missions-list-view").classList.contains("hidden")).toBe(false);
		expect(page.el("cron-detail-wrap").classList.contains("active")).toBe(false);
	});

	it.each(actions)("%s: another mission opened meanwhile stays open and untouched", async (_name, code, call, body) => {
		const { page, answer } = await start(code, call, body);
		await page.run("backToMissionsList(); selectCronJob('b')");
		await answer();
		expect(page.alerts).toEqual([]);
		expect(page.state().selectedJob?.id).toBe("b");
		expect(page.state().selectedJob?.lastRun).toBeUndefined();
		expect(page.el("cron-detail-name").textContent).toBe("Job b");
		expect(page.el("cron-detail-wrap").classList.contains("active")).toBe(true);
	});

	it("a refresh of the mission left behind does not reopen it", async () => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		let send = () => {};
		page.answers["GET /api/cron"] = () => new Promise((done) => {
			send = () => done(new Response(JSON.stringify({ missions: [job("a"), job("b")], settings: {} }), { status: 200 }));
		});
		await page.run("void refreshSelectedCronJob()");
		await page.run("backToMissionsList(); selectCronJob('b')");
		send();
		await page.settle();
		expect(page.state().selectedJob?.id).toBe("b");
		expect(page.el("cron-detail-name").textContent).toBe("Job b");
	});

	it("an edit whose typed schedule is still being read saves to its own mission, with its own settings", async () => {
		const page = await mount();
		await page.run("selectCronJob('a')");
		await page.run("editCronJob()");
		await page.run("pickMissionImageEngine('cron-edit-image-engine', 'grok')");
		await page.run("SchedulePicker.mount(document.getElementById('cron-edit-sched-picker'), { schedule: 'every morning' })");
		// The picker's own next-run previews ask here too, so every held answer is kept.
		const held: Array<() => void> = [];
		page.answers["POST /api/cron/parse-schedule"] = () => new Promise((done) => {
			held.push(() => done(new Response(JSON.stringify({ ok: true, schedule: "0 8 * * *" }), { status: 200 })));
		});
		page.answers["PATCH /api/cron/a"] = reply(200, OK);
		page.answers["PATCH /api/cron/b"] = reply(200, { ok: true, job: job("b") });
		await page.run("void saveCronJobEdits()");
		await page.run("backToMissionsList(); selectCronJob('b'); editCronJob()");
		for (const answer of held) answer();
		await page.settle();
		expect(page.sent("PATCH /api/cron/b")).toHaveLength(0);
		expect(page.sent("PATCH /api/cron/a").map((r) => r.body)).toMatchObject([{ name: "Job a", schedule: "0 8 * * *", imageEngine: "grok" }]);
		expect(page.alerts).toEqual([]);
		expect(page.state().selectedJob?.id).toBe("b");
	});
});
