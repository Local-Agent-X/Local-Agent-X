// open_mockup_editor ends the turn on its message, as its policy row's
// `asksUser` says, and only when the editor opened.
import { describe, expect, it } from "vitest";
import { collectAskedQuestions } from "./ask-user-terminal.js";

describe("open_mockup_editor as a turn-ending call", () => {
	it("ends the turn on its message, only when it opened", () => {
		const call = { tool: "open_mockup_editor", args: { app: "shop", message: "Have a look." } } as never;
		const ran = (resultStatus: string) => [{ tool: "open_mockup_editor", resultStatus }] as never;
		expect(collectAskedQuestions([call], ran("ok"))).toEqual([{ text: "Have a look.", drawnByClient: false }]);
		expect(collectAskedQuestions([call], ran("error"))).toEqual([]);
	});
});
