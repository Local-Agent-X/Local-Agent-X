// device-paths tests — pin the phone tunnel's HTTP allowlist. This list is the
// ONLY boundary between the phone and the desktop's HTTP surface (the tunnel
// injects full operator auth on every proxied request), so widening it must be
// a conscious, reviewed act — this test makes a drive-by addition fail loudly.

import { describe, it, expect } from "vitest";
import { DEVICE_HTTP_EXACT, DEVICE_HTTP_PREFIXES, DEVICE_HTTP_ROUTES, deviceRequestTarget, isDeviceAllowedPath, isDeviceAllowedRequest } from "./device-paths.js";

describe("device allowlist", () => {
  it("is exactly the reviewed set — widening it requires updating this pin", () => {
    expect([...DEVICE_HTTP_PREFIXES].sort()).toEqual(
      ["/api/apps", "/api/code-folders", "/api/providers", "/api/sessions", "/api/workspace/browse", "/apps/", "/files/", "/local-files/", "/images/", "/uploads/", "/videos/", "/api/voices/setup/call-system", "/api/collab", "/api/sync/device", "/api/connectors/", "/api/human-check/"].sort(),
    );
  });

  // Updating this app from the phone (owner's call, 2027-01-01): the phone's own
  // status and presses, and none of the desktop page's update routes.
  it("lets the phone press the app's update, and reach no other update route", () => {
    expect(isDeviceAllowedRequest("GET", "/api/updates/phone")).toBe(true);
    for (const press of ["start", "restart-now", "cancel-restart"]) {
      expect(isDeviceAllowedRequest("POST", `/api/updates/phone/${press}`), press).toBe(true);
      for (const verb of ["GET", "PUT", "DELETE"]) expect(isDeviceAllowedRequest(verb, `/api/updates/phone/${press}`), verb).toBe(false);
    }
    expect(isDeviceAllowedRequest("POST", "/api/updates/phone")).toBe(false);
    for (const p of ["/api/updates", "/api/updates/", "/api/updates/apply", "/api/updates/check", "/api/updates/progress", "/api/updates/running-work", "/api/updates/phone/", "/api/updates/phone/x", "/api/updates/phone/start/x", "/api/updates/phoneX"]) {
      for (const verb of ["GET", "POST"]) expect(isDeviceAllowedRequest(verb, p), `${verb} ${p}`).toBe(false);
    }
    expect(deviceRequestTarget("http://127.0.0.1:7007", "POST", "/api/updates/phone/start/../../apply")).toBeNull();
  });

  // Personal agents and their drafts (owner's call, 2026-11-30): pinned by
  // path and method, so a new route or a new method fails here first.
  it("lets the phone reach personal agents by method, never making or deleting one", () => {
    expect(DEVICE_HTTP_ROUTES.map((r) => `${r.methods.join(",")} ${r.path.source}`)).toEqual([
      "GET ^\\/api\\/personal-agents$",
      "GET,PATCH ^\\/api\\/personal-agents\\/[^/]+$",
      "GET ^\\/api\\/personal-agents\\/[^/]+\\/activity(?:\\/[^/]+)?$",
      "GET ^\\/api\\/personal-agents\\/[^/]+\\/approvals$",
      "GET ^\\/api\\/personal-agents\\/[^/]+\\/triggers$",
      "POST ^\\/api\\/personal-agents\\/[^/]+\\/jobs\\/[^/]+\\/run$",
      "GET,PUT ^\\/api\\/personal-agents\\/[^/]+\\/notes$",
      "GET,POST ^\\/api\\/personal-agents\\/[^/]+\\/inbox$",
      "DELETE ^\\/api\\/personal-agents\\/[^/]+\\/inbox\\/[^/]+$",
      "GET ^\\/api\\/personal-agents\\/[^/]+\\/browser$",
      "POST ^\\/api\\/personal-agents\\/[^/]+\\/browser\\/sign-out(?:-all)?$",
      "GET,PUT,DELETE ^\\/api\\/personal-agents\\/[^/]+\\/avatar$",
      "POST ^\\/api\\/upload\\/parts(?:\\/[a-f0-9]{24}(?:\\/done)?)?$",
      "GET ^\\/api\\/inbox\\/draft$",
      "POST ^\\/api\\/inbox\\/edit$",
      "POST ^\\/api\\/retract$",
      "POST ^\\/api\\/compact$",
      "GET ^\\/api\\/chat-tool-call$",
      "GET,POST ^\\/api\\/project-names$",
      "GET ^\\/api\\/project-page\\/proj-[A-Za-z0-9_-]+$",
      "PUT ^\\/api\\/project-page\\/proj-[A-Za-z0-9_-]+\\/instructions$",
      "POST ^\\/api\\/project-page\\/proj-[A-Za-z0-9_-]+\\/files$",
      "DELETE ^\\/api\\/project-page\\/proj-[A-Za-z0-9_-]+\\/files\\/[^/]+$",
      "GET ^\\/api\\/updates\\/phone$",
      "POST ^\\/api\\/updates\\/phone\\/(?:start|restart-now|cancel-restart)$",
      "GET,POST ^\\/api\\/sidebar\\/order$",
      "GET,POST ^\\/api\\/autonomy\\/chat-profile$",
      "GET ^\\/api\\/scheduled(?:\\/[^/]+(?:\\/runs\\/[^/]+)?)?$",
      "POST ^\\/api\\/scheduled\\/[^/]+\\/(?:run|paused)$",
      "GET ^\\/api\\/ai-connections$",
      "POST ^\\/api\\/ai-connections\\/[a-z-]+\\/sign-in(?:\\/(?:finish|cancel))?$",
      "POST ^\\/api\\/ai-connections\\/[a-z-]+\\/disconnect$",
    ]);
    expect(isDeviceAllowedRequest("patch", "/api/personal-agents/tpl-1")).toBe(true);
    expect(isDeviceAllowedRequest("GET", "/api/apps")).toBe(true);
    expect(isDeviceAllowedRequest("POST", "/api/personal-agents")).toBe(false);
    expect(isDeviceAllowedRequest("DELETE", "/api/personal-agents/tpl-1")).toBe(false);
    // A note in an agent's inbox can be deleted from the phone; the agent itself never.
    expect(isDeviceAllowedRequest("DELETE", "/api/personal-agents/tpl-1/inbox/note-1")).toBe(true);
    expect(isDeviceAllowedRequest("DELETE", "/api/personal-agents/tpl-1/inbox")).toBe(false);
    expect(isDeviceAllowedRequest("GET", "/api/personal-agents/")).toBe(false);
    expect(isDeviceAllowedRequest("GET", "/api/personal-agents-other")).toBe(false);
    // A path alone never lets them in: they are not prefixes.
    expect(isDeviceAllowedPath("/api/personal-agents")).toBe(false);
    expect(isDeviceAllowedPath("/api/inbox/edit")).toBe(false);
  });

  // A big attachment goes up in pieces (server/upload-parts.ts): POST on exactly the
  // three routes, never the whole-file upload, the uploads list or deleting them.
  it("lets the phone send an attachment in pieces, and nothing else about uploads", () => {
    const id = "0123456789abcdef01234567";
    expect(isDeviceAllowedRequest("POST", "/api/upload/parts")).toBe(true);
    expect(isDeviceAllowedRequest("POST", `/api/upload/parts/${id}`)).toBe(true);
    expect(isDeviceAllowedRequest("POST", `/api/upload/parts/${id}/done`)).toBe(true);
    expect(isDeviceAllowedRequest("GET", "/api/upload/parts")).toBe(false);
    expect(isDeviceAllowedRequest("POST", `/api/upload/parts/${id}/other`)).toBe(false);
    expect(isDeviceAllowedRequest("POST", "/api/upload/parts/../uploads")).toBe(false);
    expect(isDeviceAllowedRequest("POST", "/api/upload")).toBe(false);
    expect(isDeviceAllowedRequest("DELETE", "/api/uploads")).toBe(false);
    expect(isDeviceAllowedRequest("GET", "/api/uploads/stats")).toBe(false);
    // Retry and Edit take the last turn back; nothing else beside it.
    expect(isDeviceAllowedRequest("POST", "/api/retract")).toBe(true);
    expect(isDeviceAllowedRequest("GET", "/api/retract")).toBe(false);
    expect(isDeviceAllowedRequest("POST", "/api/retract/x")).toBe(false);
    // Compact, and nothing beside it; how full the chat is reads under /api/sessions.
    expect(isDeviceAllowedRequest("POST", "/api/compact")).toBe(true);
    for (const verb of ["GET", "PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(verb, "/api/compact")).toBe(false);
    for (const p of ["/api/compact/continue", "/api/compact/", "/api/compact/x", "/api/compactor", "/api/compact-eval", "/api/eval/compact"]) {
      expect(isDeviceAllowedRequest("POST", p), p).toBe(false);
    }
    expect(deviceRequestTarget("http://127.0.0.1:7007", "POST", "/api/compact/x/../continue")).toBeNull();
    expect(isDeviceAllowedRequest("GET", "/api/sessions/chat-1/context")).toBe(true);
    // A step's whole output, read only: moving a command to the background stays on the desktop.
    expect(isDeviceAllowedRequest("GET", "/api/chat-tool-call")).toBe(true);
    expect(isDeviceAllowedRequest("POST", "/api/chat-tool-call")).toBe(false);
    expect(isDeviceAllowedRequest("POST", "/api/chat-tool-call/background")).toBe(false);
    expect(isDeviceAllowedRequest("GET", "/api/chat-tool-call/background")).toBe(false);
  });

  // One chat's permission setting, and never the app's own (owner's call).
  it("lets the phone set how much the agent may do in one chat, and never the app's setting", () => {
    for (const method of ["GET", "POST"]) expect(isDeviceAllowedRequest(method, "/api/autonomy/chat-profile"), method).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(method, "/api/autonomy/chat-profile"), method).toBe(false);
    for (const p of ["/api/autonomy", "/api/autonomy/profile", "/api/autonomy/texts", "/api/autonomy/chat-profile/", "/api/autonomy/chat-profile/x", "/api/autonomy/chat-profileX"]) {
      for (const method of ["GET", "POST"]) expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
    }
    expect(deviceRequestTarget("http://127.0.0.1:7007", "POST", "/api/autonomy/chat-profile/../profile")).toBeNull();
  });

  // The phone makes a new folder to code in (owner's call, 2026-12-26); a project
  // and the workspace's file writes stay refused.
  it("lets the phone make a new code folder, and still no project or workspace file change", () => {
    expect(isDeviceAllowedRequest("POST", "/api/code-folders/new")).toBe(true);
    for (const p of ["/api/code-foldersX", "/api/code-folders-new", "/api/projects", "/api/projects/from-starter", "/api/workspace/files", "/api/workspace/files/a.md/rename"]) {
      expect(isDeviceAllowedRequest("POST", p), p).toBe(false);
    }
  });

  // It browses to that folder (owner's call, 2026-12-26). How far it may look is the
  // user's own setting, so no path that reads or saves settings is ever let in.
  it("lets the phone browse folders to code in, and never reach the setting that decides how far", () => {
    expect(isDeviceAllowedRequest("GET", "/api/code-folders/browse")).toBe(true);
    const origin = "http://127.0.0.1:7007";
    expect(deviceRequestTarget(origin, "GET", "/api/code-folders/browse?path=C%3A%5Cdev")?.search).toBe("?path=C%3A%5Cdev");
    for (const method of ["GET", "POST", "PUT", "PATCH"]) {
      for (const p of ["/api/settings", "/api/settings/schema", "/api/security/file-access", "/api/code-folders/../settings", "/api/code-folders/%2e%2e/settings"]) {
        expect(deviceRequestTarget(origin, method, p), `${method} ${p}`).toBeNull();
      }
    }
  });

  // One project's page (owner's call, 2027-01-02): four requests and no other.
  it("lets the phone read a project's page, save its instructions, and add and remove a file", () => {
    const page = "/api/project-page/proj-m1-ab";
    const open: Array<[string, string]> = [["GET", page], ["PUT", `${page}/instructions`], ["POST", `${page}/files`], ["DELETE", `${page}/files/Q3%20plan.pdf`]];
    const paths = [page, `${page}/instructions`, `${page}/files`, `${page}/files/Q3%20plan.pdf`, `${page}/files/a/b`, `${page}/agents`, `${page}/memory`, "/api/project-page", "/api/project-page/", "/api/project-page/other"];
    for (const path of paths) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        expect(isDeviceAllowedRequest(method, path), `${method} ${path}`).toBe(open.some(([m, p]) => m === method && p === path));
      }
    }
    expect(deviceRequestTarget("http://127.0.0.1:1", "DELETE", `${page}/files/../../../projects/proj-m1-ab`)).toBeNull();
  });

  // The phone groups its chats by project and makes one by name (owner's call,
  // 2026-12-25); the projects themselves stay refused whatever the method.
  it("lets the phone read project names and add one, and never reach a project", () => {
    expect(isDeviceAllowedRequest("GET", "/api/project-names")).toBe(true);
    expect(isDeviceAllowedRequest("POST", "/api/project-names")).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect(isDeviceAllowedRequest(method, "/api/project-names"), method).toBe(false);
    }
    for (const p of ["/api/project-names/", "/api/project-names/x", "/api/project-names/proj-1", "/api/project-namesX", "/api/projects", "/api/projects/", "/api/projects/from-starter", "/api/projects/proj-1", "/api/projects/proj-1/agents", "/api/projects/proj-1/files"]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
      }
    }
  });

  // The phone shows and changes the sidebar's order and pinned chats, and nothing
  // else the desktop keeps about its sidebar.
  it("lets the phone read and change the sidebar's order, and no pinned page", () => {
    for (const method of ["GET", "POST"]) expect(isDeviceAllowedRequest(method, "/api/sidebar/order"), method).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(method, "/api/sidebar/order"), method).toBe(false);
    for (const p of ["/api/sidebar", "/api/sidebar/", "/api/sidebar/order/", "/api/sidebar/order/x", "/api/sidebar/orders", "/api/sidebar/pins", "/api/sidebar/pins/x"]) {
      for (const method of ["GET", "POST", "DELETE"]) expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
    }
  });

  // The phone lists what is scheduled, runs a job now and pauses it. Making, changing
  // and deleting one, and the full record of it, stay on this computer.
  it("lets the phone read what is scheduled, run it and pause it, and never reach the jobs themselves", () => {
    for (const p of ["/api/scheduled", "/api/scheduled/cron_1", "/api/scheduled/cron_1/runs/run_1"]) {
      expect(isDeviceAllowedRequest("GET", p), p).toBe(true);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
    }
    for (const p of ["/api/scheduled/cron_1/run", "/api/scheduled/cron_1/paused"]) {
      expect(isDeviceAllowedRequest("POST", p), p).toBe(true);
      expect(isDeviceAllowedRequest("GET", p), p).toBe(false);
    }
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      for (const p of ["/api/cron", "/api/cron/settings", "/api/cron/cron_1", "/api/cron/cron_1/toggle", "/api/cron/cron_1/history", "/api/cron/cron_1/reports", "/api/missions", "/api/schedules", "/api/scheduled/", "/api/scheduledX", "/api/scheduled/cron_1/runs", "/api/scheduled/cron_1/delete"]) {
        expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
      }
    }
  });

  // The phone sees which AIs are connected, signs in to one and out of one (owner's
  // calls, 2027-01-01 and 01-02). Keys and the desktop's own sign-in routes stay out.
  it("lets the phone list the AIs, sign in to one and out of one, and nothing else about them", () => {
    expect(isDeviceAllowedRequest("GET", "/api/ai-connections")).toBe(true);
    for (const p of ["/api/ai-connections/codex/sign-in", "/api/ai-connections/codex/sign-in/finish", "/api/ai-connections/codex/sign-in/cancel", "/api/ai-connections/codex/disconnect"]) {
      expect(isDeviceAllowedRequest("POST", p), p).toBe(true);
      for (const method of ["GET", "PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(isDeviceAllowedRequest(method, "/api/ai-connections"), method).toBe(false);
    for (const p of ["/api/ai-connections/", "/api/ai-connections/codex", "/api/ai-connections/codex/key", "/api/ai-connections/codex/sign-in/x", "/api/ai-connections/codex/disconnect/x", "/api/ai-connections/disconnect", "/api/ai-connections/a/b/sign-in", "/api/auth/login", "/api/auth/status", "/api/auth/anthropic/setup-token", "/api/auth/logout", "/api/secrets"]) {
      for (const method of ["GET", "POST", "DELETE"]) expect(isDeviceAllowedRequest(method, p), `${method} ${p}`).toBe(false);
    }
    expect(deviceRequestTarget("http://127.0.0.1:7007", "POST", "/api/ai-connections/../auth/login")).toBeNull();
  });

  // The phone shows the desktop's themes (owner's call, 2026-11-29): it reads
  // the list and a theme's picture, and never reaches the writes beside them.
  it("lets the phone read themes and nothing that changes one", () => {
    expect([...DEVICE_HTTP_EXACT].sort()).toEqual(["/api/skins", "/api/skins/effect", "/api/skins/picture"]);
    expect(isDeviceAllowedPath("/api/skins")).toBe(true);
    expect(isDeviceAllowedPath("/api/skins/picture")).toBe(true);
    expect(isDeviceAllowedPath("/api/skins/effect")).toBe(true);
    for (const p of ["/api/skins/save", "/api/skins/remove", "/api/skins/copy", "/api/skins/background", "/api/skins/remove-background", "/api/skins/season", "/api/skins/picture/x", "/api/skins/effect/x", "/api/skinsX", "/skins/my-dungeon/background.png"]) {
      expect(isDeviceAllowedPath(p), p).toBe(false);
    }
  });

  // A file outside the workspace (owner's call, 2026-11-26): the path is checked
  // here for credential files, as /files is; server/local-files.ts decides the rest.
  it("lets a local file through and refuses a credential file or a malformed path", () => {
    expect(isDeviceAllowedPath("/local-files/" + encodeURIComponent("C:\\Users\\me\\Pictures\\photo.png"))).toBe(true);
    expect(isDeviceAllowedPath("/local-files/" + encodeURIComponent("C:\\Users\\me\\.ssh\\id_ed25519"))).toBe(false);
    expect(isDeviceAllowedPath("/local-files/" + encodeURIComponent("C:\\Users\\me\\project\\.env"))).toBe(false);
    expect(isDeviceAllowedPath("/local-files/%E0%A4%A")).toBe(false);
    expect(isDeviceAllowedPath("/local-files/")).toBe(false);
  });

  it("allows the served-media prefixes the phone renders from", () => {
    for (const p of [
      "/uploads/abcd1234-budget.xlsx", // send_file staged doc
      "/uploads/photo.png",
      "/images/generated.png",
      "/videos/clip.mp4",
      "/api/sessions/mobile-123",
      "/api/apps",
      "/apps/foo/index.html",
      "/api/providers",
      "/api/code-folders",
      "/api/collab",
      "/api/collab/start",
      "/api/collab/stop",
      "/api/connectors/home-remote/power", // an app's call through its connector
      "/api/human-check/mobile-abc/tap", // the user ticking a check handed to them
    ]) {
      expect(isDeviceAllowedPath(p), p).toBe(true);
    }
  });

  it("refuses the workspace-wide and operator surfaces", () => {
    for (const p of [
      "/files/",
      "/api/chat",
      "/api/config",
      "/api/upload",
      "/api/artifacts",
      "/api/projects", // the phone reaches code folders and project names only, never a project's rosters, secrets or tools
      "/api/projects/proj-1",
      "/api/connectors", // the listing names every connector and its folder
      "/api/connectorsX/evil",
      // An app's conversations with the user's agents, and who may have them:
      // the tunnel carries the operator's authority, so neither is the phone's.
      "/api/app-chat/hub/threads/main/messages",
      "/api/app-chat-grants",
      "/api/app-chat-grants/hub/forget",
      "/uploads", // no trailing slash → not the served prefix
      "/uploadsX/evil",
      "/",
    ]) {
      expect(isDeviceAllowedPath(p), p).toBe(false);
    }
  });
});

// The owner opened the workspace to the paired phone (2026-10-24) so a reply's
// workspace link opens there; a credential file stays out, however it is spelled.
describe("workspace files over the phone tunnel", () => {
  it("allows a workspace document", () => {
    for (const p of ["/files/resume-agency/Pedro-Manrique-Resume.pdf", "/files/loogle.html", "/files/reports/q3%20draft.docx"]) {
      expect(isDeviceAllowedPath(p), p).toBe(true);
    }
  });

  it("refuses a credential file, encoded or traversed", () => {
    for (const p of ["/files/apps/shop/.env", "/files/apps/shop/.env.local", "/files/keys/id_rsa", "/files/a/%2E%2E/.env", "/files/apps%2Fshop%2F.env", "/files/%E0%A4%A"]) {
      expect(isDeviceAllowedPath(p), p).toBe(false);
    }
  });
});

describe("deviceRequestTarget: the path judged is the path fetched", () => {
  const origin = "http://127.0.0.1:7007";

  it.each([
    "/api/apps/../settings",
    "/api/apps/%2e%2e/settings",
    "/api/apps/.%2E/settings",
    "/api/apps/x/../../secrets?a=1",
    "/api/apps\\..\\settings",
    "/files/../api/settings",
    "/files/notes/../apps/shop/.env",
    "/api/skins/../sync/configure",
  ])("refuses %s, which reaches somewhere else", (path) => {
    expect(deviceRequestTarget(origin, "GET", path)).toBeNull();
  });

  it.each(["@example.com/api/apps", "", "api/apps", ".example.com/api/apps"])("refuses %j, which names no path here", (path) => {
    expect(deviceRequestTarget(origin, "GET", path)).toBeNull();
  });

  it("keeps an allowed path and its query as sent", () => {
    expect(deviceRequestTarget(origin, "GET", "/api/apps?limit=5")?.href).toBe(`${origin}/api/apps?limit=5`);
    expect(deviceRequestTarget(origin, "GET", "/files/My%20Notes/a..b.pdf")?.href).toBe(`${origin}/files/My%20Notes/a..b.pdf`);
    // Folded back inside what is allowed, it is judged as where it lands.
    expect(deviceRequestTarget(origin, "GET", "/api/skins/../apps")?.href).toBe(`${origin}/api/apps`);
  });

  it("a prefix ends on a whole segment", () => {
    expect(isDeviceAllowedPath("/api/apps/board/state")).toBe(true);
    expect(isDeviceAllowedPath("/api/apps-other")).toBe(false);
    expect(isDeviceAllowedPath("/api/collaborators")).toBe(false);
    expect(isDeviceAllowedPath("/api/sync/device-list")).toBe(false);
  });
});
