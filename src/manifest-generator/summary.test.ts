import { describe, expect, it } from "vitest";
import { AGENT_DENIED_ROUTES } from "../rbac-agent-denials.js";
import { scanApiRoutes } from "./route-scanner.js";
import { APP_MAP_APPS_SHOWN, APP_MAP_ROUTE_CHARS, builtAppLines, routeLines, userOnlyControlsLine } from "./summary.js";

const app = (name: string, modifiedMs: number) => ({ name, path: `workspace/apps/${name}`, files: ["index.html"], modifiedMs });

describe("the App Map's built apps", () => {
  it("stays the same size however many apps there are: the newest are named, the rest counted", () => {
    const [line] = builtAppLines(Array.from({ length: 141 }, (_, k) => app(`app-${k}`, k)));
    expect(line.startsWith("- Most recently changed: app-140, app-139,")).toBe(true);
    expect(line).toContain(`app-${141 - APP_MAP_APPS_SHOWN};`);
    expect(line).not.toContain(`app-${140 - APP_MAP_APPS_SHOWN},`);
    expect(line).toContain(`and ${141 - APP_MAP_APPS_SHOWN} more. \`app_list\` lists every app`);
    const many = builtAppLines(Array.from({ length: 1000 }, (_, k) => app(`a-much-longer-app-name-${k}`, k))).join("\n");
    expect(many.length).toBeLessThan(500);
  });

  it("names every app when they fit, newest first, and says when there are none", () => {
    expect(builtAppLines([app("calendar", 1), app("notes", 2)])).toEqual(["- notes, calendar"]);
    expect(builtAppLines([])).toEqual(["- No apps built yet"]);
  });
});

const route = (method: string, path: string) => ({ method, path, description: "" });

describe("the App Map's API routes", () => {
  it("says each method once per resource, a method alone for the resource's own path, and plain GETs together", () => {
    const [, ...lines] = routeLines([
      route("GET", "/api/cron"), route("POST", "/api/cron"), route("DELETE", "/api/cron/:id"), route("DELETE", "/api/cron/:id/runs"),
      route("GET", "/api/brands"), route("GET", "/api/workers"), route("GET", "/not-api"),
    ]);
    expect(lines).toEqual(["- cron: GET; POST; DELETE :id, :id/runs", "- Only GET /api/<resource>: brands, workers"]);
    expect(routeLines([])).toEqual([]);
  });

  it("marks a resource with more paths than it names", () => {
    const [, line] = routeLines(Array.from({ length: 9 }, (_, k) => route("GET", `/api/x/p${k}`)));
    expect(line).toMatch(/^- x: GET p0, .*; …$/);
  });

  it("names every resource of the real app, and does not grow past its limit as routes are added", () => {
    const real = scanApiRoutes();
    const more = Array.from({ length: 300 }, (_, k) => route("POST", `/api/${["cron", "agents", "memory", "chats", "usage"][k % 5]}/a-new-path-${k}`));
    const grown = [...real, ...more, ...Array.from({ length: 20 }, (_, r) => Array.from({ length: 8 }, (_, k) => route("POST", `/api/new-${r}/action-${k}`))).flat()];
    for (const routes of [real, grown]) {
      const text = routeLines(routes).join("\n");
      expect(text.length).toBeLessThanOrEqual(APP_MAP_ROUTE_CHARS);
      for (const r of routes) {
        const resource = /^\/api\/([^/]+)/.exec(r.path)?.[1];
        if (resource) expect(text, r.path).toMatch(new RegExp(`(?:^- |[:,] )${resource.replace(/[*]/g, "\\*")}(?:[:,]|$)`, "m"));
      }
    }
  });
});

describe("the controls that are the user's alone", () => {
  it("names every place, with a Settings tab said once", () => {
    const line = userOnlyControlsLine();
    for (const { place } of AGENT_DENIED_ROUTES) {
      if (!place) continue;
      const [root, tab, part] = place.split(" → ");
      const said = line.split("; ").find((group) => group.includes(tab ? `${root} → ${tab}` : place));
      expect(said, place).toBeDefined();
      if (part) expect(said, place).toContain(part);
      if (tab) expect(line.split(`Settings → ${tab}`).length - 1, place).toBe(1);
    }
    expect(line).toContain("Settings → Security itself, and its ");
  });
});
