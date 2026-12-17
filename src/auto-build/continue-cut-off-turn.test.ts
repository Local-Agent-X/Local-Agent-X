// An autonomous build's chat picks itself back up when a turn dies on an
// error: only for an autonomous build with steps still open, never for an
// error only the owner can fix, and in a short chain that ends on a repeat.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { workflow, openSteps, sends } = vi.hoisted(() => ({
	workflow: { mode: "autonomous" as string | undefined },
	openSteps: { list: ["Finish gates: break-it, quality, security, look", "Walkthrough and report"] },
	sends: [] as { compose: () => string | null; onEnded?: () => void }[],
}));

vi.mock("./workflow-state.js", () => ({
	readAppBuildWorkflow: () => (workflow.mode ? { mode: workflow.mode } : null),
}));
vi.mock("../tools/task-tools.js", () => ({
	getOpenTasksForSession: () => openSteps.list.map((description, i) => ({ id: `t${i}`, description })),
}));
vi.mock("../chat-ws/app-message.js", () => ({
	isUserChat: (id: string) => id.startsWith("chat-"),
	sendAppMessageWhenIdle: (_id: string, compose: () => string | null, onEnded?: () => void) => {
		sends.push({ compose, onEnded });
		return true;
	},
}));

import {
	AUTO_CONTINUES_PER_FAILURE, continueCutOffBuildTurn, cutOffContinue, cutOffContinueMessage,
	noteChatTurnStarted, _resetCutOffContinueForTest,
} from "./continue-cut-off-turn.js";

const badJson = (column: number, req: string) => ({
	code: "transport_error",
	message: `Anthropic 400: {"type":"error","error":{"type":"invalid_request_error","message":"The request body is not valid JSON: unexpected end of hex escape at line 1 column ${column}"},"request_id":"${req}"}`,
});
const overloaded = { code: "transport_error", message: "Anthropic 529: overloaded_error" };
const steps = ["Finish gates", "Walkthrough"];

beforeEach(() => {
	workflow.mode = "autonomous";
	openSteps.list = ["Finish gates: break-it, quality, security, look", "Walkthrough and report"];
	sends.length = 0;
	_resetCutOffContinueForTest();
});

describe("whether a cut-off turn is continued", () => {
	it("continues an autonomous build with steps open, as the first of the chain", () => {
		expect(cutOffContinue({ mode: "autonomous", openSteps: steps, error: badJson(525600, "req_011Ci59E45PEZSdCao1rze9j"), previous: undefined }))
			.toMatchObject({ attempt: 1 });
	});

	it("leaves a supervised build, an unrecorded mode, and a finished plan to the owner", () => {
		const error = badJson(1, "req_a");
		expect(cutOffContinue({ mode: "supervised", openSteps: steps, error, previous: undefined })).toBeNull();
		expect(cutOffContinue({ mode: undefined, openSteps: steps, error, previous: undefined })).toBeNull();
		expect(cutOffContinue({ mode: "autonomous", openSteps: [], error, previous: undefined })).toBeNull();
	});

	it("leaves an error only the owner can fix: sign-in, billing, a missing model, a refusal", () => {
		for (const message of [
			"Anthropic 401: authentication_error invalid x-api-key",
			"Your credit balance is too low to access the Anthropic API",
			"Anthropic 404: model: claude-x not found",
		]) {
			expect(cutOffContinue({ mode: "autonomous", openSteps: steps, error: { code: "transport_error", message }, previous: undefined })).toBeNull();
		}
	});

	it("stops on the same error again, even with a new request id and column", () => {
		const first = cutOffContinue({ mode: "autonomous", openSteps: steps, error: badJson(525600, "req_011Ci59E45PEZSdCao1rze9j"), previous: undefined })!;
		expect(cutOffContinue({ mode: "autonomous", openSteps: steps, error: badJson(531877, "req_011CiAAAAAAAAAAAAAAAAAAA"), previous: first })).toBeNull();
	});

	it("goes on after a different error, up to the cap", () => {
		const first = cutOffContinue({ mode: "autonomous", openSteps: steps, error: badJson(1, "req_a"), previous: undefined })!;
		const second = cutOffContinue({ mode: "autonomous", openSteps: steps, error: overloaded, previous: first })!;
		expect(second.attempt).toBe(2);
		expect(AUTO_CONTINUES_PER_FAILURE).toBe(2);
		expect(cutOffContinue({ mode: "autonomous", openSteps: steps, error: { code: "x", message: "exception: fetch failed" }, previous: second })).toBeNull();
	});
});

describe("the message the chat gets", () => {
	it("says it is the app's, what failed, the open steps, and to not redo what took effect", () => {
		const text = cutOffContinueMessage(overloaded, steps, 1);
		expect(text.startsWith("(Sent by the app, not typed by the user: your last turn ended on an error. Continuing on its own, 1 of 2.)")).toBe(true);
		expect(text).toContain("The error: transport_error: Anthropic 529: overloaded_error");
		expect(text).toContain("  1. Finish gates\n  2. Walkthrough");
		expect(text).toContain("do not repeat an action that already took effect");
	});
});

describe("continuing a chat", () => {
	it("sends the continue when the chat is idle, naming the open steps", () => {
		continueCutOffBuildTurn("chat-habits", overloaded);
		expect(sends).toHaveLength(1);
		expect(sends[0]!.compose()).toContain("1. Finish gates: break-it, quality, security, look");
	});

	it("sends nothing for a background session or a build that is not autonomous", () => {
		continueCutOffBuildTurn("cron-nightly", overloaded);
		workflow.mode = "supervised";
		continueCutOffBuildTurn("chat-habits", overloaded);
		expect(sends).toHaveLength(0);
	});

	it("a turn that starts first, the owner's own continue, cancels it", () => {
		continueCutOffBuildTurn("chat-habits", overloaded);
		noteChatTurnStarted("chat-habits");
		expect(sends[0]!.compose()).toBeNull();
	});

	it("sends nothing when the steps were finished by the time the chat is idle", () => {
		continueCutOffBuildTurn("chat-habits", overloaded);
		openSteps.list = [];
		expect(sends[0]!.compose()).toBeNull();
	});

	it("chains while its own turn runs, ends on a repeat, and starts fresh once that turn is over", () => {
		continueCutOffBuildTurn("chat-habits", badJson(525600, "req_a"));
		expect(sends[0]!.compose()).toContain("1 of 2");
		// The continued turn dies on the same error: the chain ends there.
		continueCutOffBuildTurn("chat-habits", badJson(531877, "req_b"));
		expect(sends).toHaveLength(1);
		// A different error from that same turn is the second link.
		continueCutOffBuildTurn("chat-habits", overloaded);
		sends[0]!.onEnded?.();
		expect(sends[1]!.compose()).toContain("2 of 2");
		sends[1]!.onEnded?.();
		// The owner's next turn failing starts a new chain.
		continueCutOffBuildTurn("chat-habits", badJson(3, "req_c"));
		expect(sends[2]!.compose()).toContain("1 of 2");
	});
});
