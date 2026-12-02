// The serve port the egress gate withholds: the configured one while serving
// is on, read from the setting on every check, and each port a serve listener
// holds right now, whatever the setting says.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addMcpServeBoundPort, DEFAULT_MCP_SERVE_LAN_PORT, DEFAULT_MCP_SERVE_PORT, mcpServeConfigPath, mcpServeReservedPorts, readMcpServeSwitch, removeMcpServeBoundPort } from "./mcp-serve-port.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-port-")); });
afterEach(() => {
  removeMcpServeBoundPort(41001);
  removeMcpServeBoundPort(41002);
  rmSync(dir, { recursive: true, force: true });
});

const setting = (value: unknown) => writeFileSync(mcpServeConfigPath(dir), typeof value === "string" ? value : JSON.stringify(value));

describe("the serve port the egress gate withholds", () => {
  it("is none with no setting, serving off, or a setting that does not parse", () => {
    expect(mcpServeReservedPorts(dir)).toEqual([]);
    setting({ enabled: false, port: 41001 });
    expect(mcpServeReservedPorts(dir)).toEqual([]);
    setting({ enabled: "yes", port: 41001 });
    expect(mcpServeReservedPorts(dir)).toEqual([]);
    setting("{ nope");
    expect(mcpServeReservedPorts(dir)).toEqual([]);
    setting("null");
    expect(mcpServeReservedPorts(dir)).toEqual([]);
  });

  it("is the configured port while serving is on, before anything binds", () => {
    setting({ enabled: true, port: 41001 });
    expect(mcpServeReservedPorts(dir)).toEqual(["41001"]);
    setting({ enabled: true, port: 99999 });
    expect(mcpServeReservedPorts(dir)).toEqual([String(DEFAULT_MCP_SERVE_PORT)]);
  });

  it("holds a bound port whatever the setting says, until the listener closes", () => {
    addMcpServeBoundPort(41002);
    expect(mcpServeReservedPorts(dir)).toEqual(["41002"]);
    setting({ enabled: true, port: 41001 });
    expect(mcpServeReservedPorts(dir).sort()).toEqual(["41001", "41002"]);
    removeMcpServeBoundPort(41002);
    expect(mcpServeReservedPorts(dir)).toEqual(["41001"]);
  });

  it("is the home network's port too while serving and the home network are both on", () => {
    setting({ enabled: true, port: 41001, homeNetwork: true, lanPort: 41002 });
    expect(mcpServeReservedPorts(dir).sort()).toEqual(["41001", "41002"]);
    setting({ enabled: true, port: 41001, homeNetwork: true });
    expect(mcpServeReservedPorts(dir).sort()).toEqual(["41001", String(DEFAULT_MCP_SERVE_LAN_PORT)]);
    setting({ enabled: true, port: 41001, homeNetwork: false, lanPort: 41002 });
    expect(mcpServeReservedPorts(dir)).toEqual(["41001"]);
    setting({ enabled: false, port: 41001, homeNetwork: true, lanPort: 41002 });
    expect(mcpServeReservedPorts(dir)).toEqual([]);
  });

  it("reads the switch with one rule", () => {
    const off = { enabled: false, port: DEFAULT_MCP_SERVE_PORT, homeNetwork: false, lanPort: DEFAULT_MCP_SERVE_LAN_PORT };
    expect(readMcpServeSwitch(dir)).toEqual(off);
    setting({ enabled: true, port: 41001, peers: [] });
    expect(readMcpServeSwitch(dir)).toEqual({ ...off, enabled: true, port: 41001 });
    setting({ enabled: true, port: 41001, homeNetwork: "yes", lanPort: 70000 });
    expect(readMcpServeSwitch(dir)).toEqual({ ...off, enabled: true, port: 41001 });
    setting({ enabled: true, port: 41001, homeNetwork: true, lanPort: 41002 });
    expect(readMcpServeSwitch(dir)).toEqual({ enabled: true, port: 41001, homeNetwork: true, lanPort: 41002 });
  });
});
