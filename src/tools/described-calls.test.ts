// A tool that declares its card sentence says an argument (describeCallSays) is
// held to it: a spoken question leaves that argument out, so a declaration the
// sentence does not keep would hide it from the person saying yes. Every tool
// of the runtime catalog, each declared argument with a value of its own.
import { beforeAll, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { collectRuntimeTools } from "./runtime-tool-names.js";

let declaring: ToolDefinition[];
beforeAll(async () => { declaring = [...(await collectRuntimeTools()).values()].filter((tool) => tool.describeCallSays); });

type Schema = { properties?: Record<string, { type?: string; enum?: string[] }> };

/** One call per value of each listed argument, every other one a word of its own. */
function calls(tool: ToolDefinition): Array<Record<string, unknown>> {
  const properties = Object.entries((tool.parameters as Schema).properties ?? {});
  const base = Object.fromEntries(properties.filter(([, p]) => p.type === "string").map(([name, p]) => [name, p.enum?.[0] ?? `https://${name.replace(/_/g, "-")}.example/x`]));
  const listed = properties.filter(([, p]) => p.enum);
  return [base, ...listed.flatMap(([name, p]) => p.enum!.map((value) => ({ ...base, [name]: value })))];
}

describe("an argument a tool declares its sentence says", () => {
  it("is declared by the tools whose sentences quote their arguments", () => {
    expect(declaring.map((tool) => tool.name)).toEqual(expect.arrayContaining(["browser", "email_send", "http_request", "web_fetch"]));
  });

  it("is in the sentence whole, or the sentence is that value's alone", () => {
    const broken: string[] = [];
    for (const tool of declaring) {
      const all = calls(tool);
      for (const args of all) {
        const sentence = tool.describeCall!(args);
        for (const name of tool.describeCallSays!(args)) {
          const value = args[name];
          const alone = all.every((other) => other[name] === value || tool.describeCall!({ ...args, [name]: other[name] }) !== sentence);
          if (typeof value !== "string" || !(sentence.includes(value) || ((tool.parameters as Schema).properties![name].enum && alone))) broken.push(`${tool.name}.${name} in "${sentence}"`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
