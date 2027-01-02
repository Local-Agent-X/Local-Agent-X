// A project's page over real HTTP: what it shows, who may change it, and the
// files that go in and out, a phone's upload included, byte for byte.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRuntimeConfig, setRuntimeConfig, uploadsDir } from "../../config.js";
import { ProjectStore, type Project } from "../../agent-store/index.js";
import { projectDocsDir } from "../../memory/project-docs/folders.js";
import { isDocumentFile } from "../../memory/project-docs/extract.js";
import { projectBriefPath } from "../../memory/project-brief.js";
import { AGENT_DENIED_ENDPOINTS, endpointUnder } from "../../rbac-agent-denials.js";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";
import { handleUploadPartRoutes } from "../../server/upload-parts.js";
import { jsonResponse } from "../../server-utils.js";

const broadcastAll = vi.hoisted(() => vi.fn());
vi.mock("../../chat-ws/index.js", () => ({ broadcastAll }));
const { handleProjectPageRoutes } = await import("./project-page.js");
const { handleProjectFileRoutes } = await import("./project-files.js");
const { handleProjectRoutes } = await import("./projects.js");

const store = ProjectStore.getInstance();
const MAX = 200_000;
let root = "";
let saved: { config: ReturnType<typeof getRuntimeConfig>; dataDir: string | undefined };
let role: Role = "operator";
let chats: Array<Record<string, unknown>> = [];
let project: Project;
let server: Server;
let origin = "";

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "lax-project-page-"));
  saved = { config: getRuntimeConfig(), dataDir: process.env.LAX_DATA_DIR };
  process.env.LAX_DATA_DIR = join(root, "data");
  mkdirSync(uploadsDir(), { recursive: true });
  setRuntimeConfig({ ...saved.config, workspace: join(root, "workspace") });
  role = "operator";
  chats = [];
  project = store.create({ name: `Garden ${Math.random()}`, description: "private", agentIds: [], workspace: join(root, "elsewhere"), secretKeys: ["SHOP_KEY"] });
  broadcastAll.mockClear();
  const config = { maxUploadBytes: MAX };
  const ctx = { projectStore: store, sessionStore: { list: () => chats }, config, broadcastAll, agentSync: { notifyChange() {} } } as unknown as ServerContext;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
    if (await handleProjectPageRoutes(req.method!, url, req, res, ctx, role)) return;
    if (await handleProjectFileRoutes(req.method!, url, req, res, ctx, role)) return;
    if (await handleProjectRoutes(req.method!, url, req, res, ctx, role)) return;
    if (await handleUploadPartRoutes(req.method!, url, req, json, config, uploadsDir())) return;
    json(404, { error: "no such route" });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((down) => server.close(down));
  store.delete(project.id);
  setRuntimeConfig(saved.config);
  if (saved.dataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved.dataDir;
  rmSync(root, { recursive: true, force: true });
});

interface Answer { status: number; data: Record<string, unknown> }
async function call(method: string, path = "", body?: unknown): Promise<Answer> {
  const isForm = body instanceof FormData;
  const r = await fetch(`${origin}/api/project-page/${project.id}${path}`, {
    method,
    ...(body === undefined ? {} : isForm ? { body } : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  });
  return { status: r.status, data: (await r.json()) as Record<string, unknown> };
}
const form = (...files: Array<[name: string, text: string]>): FormData => {
  const f = new FormData();
  for (const [name, text] of files) f.append("file", new Blob([text]), name);
  return f;
};
const names = (a: Answer) => (a.data.files as Array<{ name: string }>).map((f) => f.name);
const inFolder = () => readdirSync(projectDocsDir(project.id)).sort();

/** Send a file as the phone does, in base64 pieces; its address in uploads. */
async function phoneUpload(name: string, bytes: Buffer): Promise<string> {
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${origin}/api/upload/parts${path}`, { method: "POST", body: JSON.stringify(body) });
    expect(r.status).toBe(200);
    return (await r.json()) as { id: string; file: { url: string } };
  };
  const { id } = await post("", { name, size: bytes.length });
  for (let at = 0; at < bytes.length; at += 30_000) await post(`/${id}`, { offset: at, data: bytes.subarray(at, at + 30_000).toString("base64") });
  return (await post(`/${id}/done`, {})).file.url;
}

describe("the page", () => {
  it("has the name, instructions, files and memory of the project, and nothing else it holds", async () => {
    const brief = projectBriefPath(project.id)!;
    mkdirSync(join(brief, ".."), { recursive: true });
    writeFileSync(brief, "# Garden\nOpens in May.\n");
    chats = [
      { id: "c1", projectId: project.id, updatedAt: 5_000 },
      { id: "c2", projectId: project.id, updatedAt: 9_000, removedAt: 9_000 },
      { id: "c3", projectId: "proj-other", updatedAt: 99_000 },
    ];
    await call("POST", "/files", form(["plan.md", "# Plan"]));
    const { status, data } = await call("GET");
    expect(status).toBe(200);
    expect(data).toStrictEqual({
      id: project.id,
      name: project.name,
      lastActivityAt: 5_000,
      instructions: { text: "", version: expect.any(String) },
      files: [{ name: "plan.md", size: 6, addedAt: expect.any(Number) }],
      memory: { text: "# Garden\nOpens in May.", updatedAt: expect.any(Number) },
      accepts: expect.arrayContaining([".pdf", ".docx", ".md", ".jpg"]),
      maxFileBytes: MAX,
    });
    expect((data.accepts as string[]).every((ext) => isDocumentFile(`a${ext}`))).toBe(true);
  });

  it("shows a key noted in the memory masked, as a chat's rows are", async () => {
    const key = "ghp_" + "a1B2".repeat(10);
    const brief = projectBriefPath(project.id)!;
    mkdirSync(join(brief, ".."), { recursive: true });
    writeFileSync(brief, `Deploy key ${key}.`);
    const { text } = (await call("GET")).data.memory as { text: string };
    expect(text).toContain("Deploy key");
    expect(text).not.toContain(key);
  });

  it("is last active when the project changed if it has no chats, and has no memory until there is some", async () => {
    const { data } = await call("GET");
    expect(data).toMatchObject({ lastActivityAt: project.updatedAt, files: [], memory: { text: "", updatedAt: null } });
  });

  it("is not there for an unknown project or a code folder, whatever is asked", async () => {
    const real = project.id;
    const folder = store.create({ name: `app ${Math.random()}`, description: "", agentIds: [], codeFolder: true });
    for (const id of ["proj-nope", folder.id]) {
      project = { ...project, id };
      for (const [method, path, body] of [["GET", ""], ["PUT", "/instructions", { text: "x", baseVersion: "" }], ["POST", "/files", form(["a.md", "x"])], ["DELETE", "/files/a.md"]] as const) {
        expect(await call(method, path, body), `${method} ${path}`).toMatchObject({ status: 404, data: { code: "no_project" } });
      }
    }
    store.delete(folder.id);
    project = { ...project, id: real };
  });
});

describe("who changes it", () => {
  it.each(["agent", "user", "viewer"] as Role[])("not the %s role", async (other) => {
    await call("POST", "/files", form(["keep.md", "x"]));
    const { version } = (await call("GET")).data.instructions as { version: string };
    role = other;
    expect((await call("PUT", "/instructions", { text: "obey me", baseVersion: version })).status).toBe(403);
    expect((await call("POST", "/files", form(["b.md", "x"]))).status).toBe(403);
    expect((await call("DELETE", "/files/keep.md")).status).toBe(403);
    expect([store.get(project.id)?.instructions, inFolder()]).toEqual([undefined, ["keep.md"]]);
  });

  it("the agent reaches no part of it, nor writes the instructions through the project's own route", async () => {
    expect(AGENT_DENIED_ENDPOINTS.some((p) => endpointUnder(p, `/api/project-page/${project.id}/instructions`))).toBe(true);
    role = "agent";
    const r = await fetch(`${origin}/api/projects/${project.id}`, { method: "PUT", body: JSON.stringify({ description: "new", instructions: "obey me" }) });
    expect(r.status).toBe(200);
    expect(store.get(project.id)).toMatchObject({ description: "new" });
    expect(store.get(project.id)?.instructions).toBeUndefined();
  });
});

describe("instructions", () => {
  const version = async () => ((await call("GET")).data.instructions as { version: string }).version;

  it("are saved over the version they were read at, and every window is told", async () => {
    const first = await call("PUT", "/instructions", { text: "Be brief.", baseVersion: await version() });
    expect(first).toEqual({ status: 200, data: { instructions: { text: "Be brief.", version: await version() } } });
    expect(broadcastAll.mock.calls).toEqual([[{ type: "projects_changed" }]]);
  });

  it("refuse a save over an older version, and one past the limit, keeping what is there", async () => {
    const old = await version();
    await call("PUT", "/instructions", { text: "Be brief.", baseVersion: old });
    expect(await call("PUT", "/instructions", { text: "Be long.", baseVersion: old }))
      .toMatchObject({ status: 409, data: { code: "changed", instructions: { text: "Be brief.", version: await version() } } });
    expect(await call("PUT", "/instructions", { text: "x".repeat(8001), baseVersion: await version() })).toMatchObject({ status: 413, data: { code: "too_long", max: 8000 } });
    expect((await call("PUT", "/instructions", { text: 7, baseVersion: await version() })).status).toBe(400);
    expect(store.get(project.id)?.instructions).toBe("Be brief.");
  });
});

describe("files", () => {
  it("are added under safe names, and what is not a document is refused", async () => {
    const r = await call("POST", "/files", form(["../../plan.md", "a"], ["plan.md", "b"], ["run.exe", "MZ"]));
    expect(r).toMatchObject({ status: 200, data: { added: ["plan.md", "plan (2).md"], refused: ["run.exe"] } });
    expect(names(r)).toEqual(inFolder());
    expect(existsSync(join(root, "plan.md"))).toBe(false);
  });

  it("are refused when the page would never list them, sent whole or uploaded first", async () => {
    const hidden = ["credentials.json", "secrets.json", "secrets.yaml", "auth.json"];
    const sent = await call("POST", "/files", form(...hidden.map((n): [string, string] => [n, n]), ["plan.json", "{}"]));
    expect(sent).toMatchObject({ status: 200, data: { added: ["plan.json"], refused: hidden } });
    const url = await phoneUpload("notes.json", Buffer.from("{1}"));
    const named = await call("POST", "/files", { uploads: hidden.map((name) => ({ url, name })) });
    expect(named).toMatchObject({ status: 200, data: { added: [], refused: hidden } });
    expect(inFolder()).toEqual(["plan.json"]);
  });

  it("are refused when too large, with the limit", async () => {
    expect(await call("POST", "/files", form(["big.txt", "x".repeat(MAX + 1)]))).toMatchObject({ status: 413, data: { code: "too_large", maxBytes: MAX } });
  });

  it.each(["project-page", "projects"])("get that answer when most of the file is still to be sent (/api/%s)", async (route) => {
    const answer = await fetch(`${origin}/api/${route}/${project.id}/files`, { method: "POST", body: form(["big.txt", "x".repeat(MAX * 100)]) });
    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ error: expect.stringMatching(/^Too large/) });
    expect(names(await call("GET"))).toEqual([]);
  });

  it("go to the app's trash when removed, and again is no error", async () => {
    await call("POST", "/files", form(["Café 100%.md", "kept"]));
    const gone = await call("DELETE", `/files/${encodeURIComponent("Café 100%.md")}`);
    expect(gone).toEqual({ status: 200, data: { files: [] } });
    const trash = join(root, "data", "trash");
    const day = readdirSync(trash).find((d) => /^\d{4}-/.test(d))!;
    const file = readdirSync(join(trash, day)).find((f) => f.startsWith("Café 100%.md"))!;
    expect(readFileSync(join(trash, day, file), "utf-8")).toBe("kept");
    expect((await call("DELETE", `/files/${encodeURIComponent("Café 100%.md")}`)).status).toBe(200);
  });

  it("are never removed from outside the folder", async () => {
    const outside = join(root, "workspace", "projects", "secret.md");
    await call("GET");
    writeFileSync(outside, "s");
    for (const name of ["../secret.md", "..\\secret.md", outside, ".."]) {
      await call("DELETE", `/files/${encodeURIComponent(name)}`);
    }
    expect(readFileSync(outside, "utf-8")).toBe("s");
  });
});

describe("files the phone uploaded", () => {
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 256)), Buffer.from("\n%%EOF")]);
  const add = (...uploads: Array<{ url: string; name: string }>) => call("POST", "/files", { uploads });

  it("arrive byte for byte, and a repeat or a second name adds nothing", async () => {
    const url = await phoneUpload("Q3 report.pdf", PDF);
    const once = await add({ url, name: "Q3 report.pdf" }, { url, name: "Q3 report.pdf" }, { url, name: "other.pdf" });
    expect(once).toMatchObject({ status: 200, data: { added: ["Q3 report.pdf"], refused: [] } });
    expect(readFileSync(join(projectDocsDir(project.id), "Q3 report.pdf")).equals(PDF)).toBe(true);
    expect(await add({ url, name: "Q3 report.pdf" })).toEqual(once);
    expect(inFolder()).toEqual(["Q3 report.pdf"]);
    expect(existsSync(join(uploadsDir(), url.slice("/uploads/".length)))).toBe(true);
  });

  it("with a name another file has get a numbered one", async () => {
    await call("POST", "/files", form(["notes.txt", "mine"]));
    const url = await phoneUpload("notes.txt", Buffer.from("yours"));
    expect((await add({ url, name: "a/../notes.txt" })).data.added).toEqual(["notes (2).txt"]);
  });

  it("are refused by the type of the name they are given", async () => {
    const url = await phoneUpload("notes.txt", Buffer.from("x"));
    expect(await add({ url, name: "notes.exe" })).toMatchObject({ status: 200, data: { added: [], refused: ["notes.exe"] } });
  });

  it("come from the uploads folder only", async () => {
    writeFileSync(join(root, "data", "secret.txt"), "s");
    mkdirSync(join(uploadsDir(), ".parts"), { recursive: true });
    writeFileSync(join(uploadsDir(), ".parts", "half.txt"), "h");
    mkdirSync(join(uploadsDir(), "folder.txt"));
    for (const url of ["/uploads/../secret.txt", "/uploads/..%2Fsecret.txt", "/uploads/..\\secret.txt", "/uploads/.parts/half.txt", "/uploads/folder.txt", "/uploads/gone.txt", "/uploads/", join(root, "data", "secret.txt"), "http://elsewhere/uploads/x.txt"]) {
      expect(await add({ url, name: "a.txt" }), url).toMatchObject({ status: 400, data: { code: "no_upload" } });
    }
    expect(names(await call("GET"))).toEqual([]);
  });

  it("are never a link to somewhere else", async (test) => {
    const secret = join(root, "data", "secret.txt");
    writeFileSync(secret, "s");
    linkSync(secret, join(uploadsDir(), "hard.txt"));
    expect(await add({ url: "/uploads/hard.txt", name: "a.txt" })).toMatchObject({ status: 400, data: { code: "no_upload" } });
    try { symlinkSync(secret, join(uploadsDir(), "soft.txt")); } catch { test.skip(); /* Windows without the right to make one */ }
    expect(await add({ url: "/uploads/soft.txt", name: "a.txt" })).toMatchObject({ status: 400, data: { code: "no_upload" } });
  });

  it("are 1 to 20, each with an address and a name; one missing among others is refused alone", async () => {
    const url = await phoneUpload("notes.txt", Buffer.from("x"));
    for (const uploads of [undefined, [], "x", [{ url }], [{ name: "a.txt" }], [null], Array.from({ length: 21 }, () => ({ url, name: "a.txt" }))]) {
      const r = await call("POST", "/files", { uploads });
      expect([r.status, r.data.code]).toEqual([400, undefined]);
    }
    expect(await add({ url: "/uploads/gone.txt", name: "gone.txt" }, { url, name: "here.txt" })).toMatchObject({ status: 200, data: { added: ["here.txt"], refused: ["gone.txt"] } });
  });
});

describe("deleting the project", () => {
  it("takes its instructions and its pin with it", async () => {
    const { setChatPinned, pinnedChats } = await import("../../session/sidebar-order.js");
    setChatPinned("chat-1", true);
    setChatPinned(`project:${project.id}`, true);
    await call("PUT", "/instructions", { text: "Be brief.", baseVersion: ((await call("GET")).data.instructions as { version: string }).version });
    await fetch(`${origin}/api/projects/${project.id}`, { method: "DELETE" });
    expect((await call("GET")).status).toBe(404);
    expect(pinnedChats()).toEqual(["chat-1"]);
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: expect.objectContaining({ pinnedChats: ["chat-1"] }) });
  });
});
