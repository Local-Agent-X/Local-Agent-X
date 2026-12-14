import { describe, expect, it } from "vitest";
import { testRunnerArgv } from "./program-argv.js";

// A non-npm project's tests run with no shell, by an executable found as git
// is: never one sitting in the project's own folder.
describe("testRunnerArgv", () => {
  it("starts python, go or cargo with the line's arguments", () => {
    let argv;
    try { argv = testRunnerArgv("go test ./..."); } catch (e) {
      // A machine without go says so, and nothing is started.
      expect((e as Error).message).toMatch(/go\.exe was not found on the PATH/);
      return;
    }
    expect(argv.args).toEqual(["test", "./..."]);
    expect(argv.file).toMatch(process.platform === "win32" ? /[\\/]go\.exe$/i : /^go$/);
  });

  it("starts nothing else", () => {
    expect(() => testRunnerArgv("rm -rf .")).toThrow(/not a test runner/);
    expect(() => testRunnerArgv("./go test")).toThrow(/not a test runner/);
  });
});
