// A hosted Agent X's browser opens on a screen kept in memory, which a paired
// phone's Live Screen shows (scripts/server/). Whoever reaches that screen can
// drive the browser, so its key must stay out of the agent's own hands.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOME_RELATIVE_DENY_DIRS } from "../src/sandbox/validate.js";
import { classifySensitivePath } from "../src/security/layer/sensitive-paths.js";

const read = (name: string) => readFileSync(join(process.cwd(), "scripts", "server", name), "utf-8");
const installer = read("install-server.sh");
const screen = read("virtual-screen.sh");

describe("the screen of a hosted Agent X", () => {
  it("keeps its key where neither the agent's file tools nor its shell can read it", () => {
    const key = /^SCREEN_KEY=\$HOME_DIR\/(.+)$/m.exec(installer)?.[1];
    expect(key).toBe(".lax/screen.key");
    expect(classifySensitivePath(`/home/agentx/${key}`)).toBe(true);
    expect(HOME_RELATIVE_DENY_DIRS).toContain(".lax");
  });

  it("answers only to programs holding that key, and never over the network", () => {
    expect(screen).toMatch(/^exec Xvfb .*-auth "\$XAUTHORITY" .*-nolisten tcp/m);
    expect(screen).toMatch(/umask 077[\s\S]*xauth /);
  });

  it("is what the agent's browser opens on", () => {
    const unit = installer.slice(installer.indexOf("/agentx.service <<UNIT"));
    expect(unit).toContain("Environment=DISPLAY=$SCREEN\n");
    expect(unit).toContain("Environment=XAUTHORITY=$SCREEN_KEY\n");
    expect(installer).not.toContain("LAX_BROWSER_HEADLESS");
  });

  it("has a picture to show while no browser is open", () => {
    const picture = /\$HERE\/([\w.-]+\.png)/.exec(screen)?.[1];
    expect(existsSync(join(process.cwd(), "scripts", "server", picture!))).toBe(true);
  });
});

describe("the memory of a hosted Agent X", () => {
  // On an 8 GB server (7940 MB) without swap, the kernel killed the build of an update
  // while Agent X was running beside it.
  it("counts an 8 GB server without swap as too small for an update, and one with 4 GB of swap as enough", () => {
    const limit = Number(/MemTotal\|SwapTotal.*\/proc\/meminfo\) < (\d+) \)\)/.exec(installer)?.[1]);
    expect(limit).toBeGreaterThan(7940 * 1024);
    expect(limit).toBeLessThan((7940 + 4096) * 1024);
  });
});
