import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptProgress } from "@earendil-works/pi-protocol";
import { describe, expect, test } from "vitest";
import {
	assistantText,
	HANDOFF_ONLY_VERSION,
	parseFoldMarkers,
	projectBusinessText,
	REFOLD_PROTOCOL_VERSION,
	REFOLD_TWO_LINE_VERSION,
} from "../../src/orchestration/context-folding/fold-protocol.ts";
import { FoldingState } from "../../src/orchestration/context-folding/folding-state.ts";

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

function step(number: number, text = "", toolNames = ["lookup"]): [Message, ...ToolResultMessage[]] {
	const calls = toolNames.map((name, index) =>
		fauxToolCall(name, { input: "tool arguments" }, { id: `call-${number}-${index}` }),
	);
	return [
		fauxAssistantMessage([...(text ? [fauxText(text)] : []), ...calls], {
			stopReason: "toolUse",
			timestamp: number + 2,
		}),
		...calls.map(
			(call): ToolResultMessage => ({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: `原始告警、日志和设备状态 ${"long payload ".repeat(45)}` }],
				isError: false,
				timestamp: number + 2,
			}),
		),
	];
}

describe("ReFold markers", () => {
	test("reads only the reserved leading lines and intersects large ranges before expanding", () => {
		const text =
			"\r\n  `progress` | `check logs`\r\n STALE – 0, 6–99999999999999999999999, bogus, 6, 8-7\r\n\r\n正文\nSTALE: 7";
		const result = parseFoldMarkers(text, 9);
		expect(result).toEqual({ progress: "check logs", named: new Set([6, 7, 8]), invalid: 2, outOfWindow: 2, staleMarker: "present" });
		expect(projectBusinessText(text)).toBe("\r\n\r\n正文\nSTALE: 7");
		expect(parseFoldMarkers("STALE: 0,1,2,3,4,8", 4)).toMatchObject({
			named: new Set([1, 2, 3]),
			outOfWindow: 3,
		});
		for (const empty of ["none", "-", "[]", "N/A", ""]) {
			expect(parseFoldMarkers(`STALE: ${empty}`, 9)).toMatchObject({ named: new Set(), invalid: 0 });
		}
	});

	test("leaves code, business whitespace and the fifth control-looking line alone", () => {
		const body = "  正文\n\n```text\nPROGRESS: 字段名\nSTALE: 状态\n```\n";
		const raw = fauxAssistantMessage([
			fauxThinking("STALE: 99"),
			fauxText("[context-manager]\nPROGRESS: 结果元数据"),
			fauxToolCall("lookup", { text: "STALE: 7" }),
			fauxText(`STALE: malformed\n${body}`),
		]);
		expect(projectBusinessText(assistantText(raw.content))).toBe(body);
		expect(projectBusinessText(body)).toBe(body);
		expect(projectBusinessText("PROGRESS: a\nSTALE: 0\nPROGRESS: b\nSTALE: 1\nSTALE: business")).toBe(
			"STALE: business",
		);
		expect(
			projectBusinessText("[context-manager] folded step 0 (historical tool data). Step references: 0.\nanswer"),
		).toBe("answer");
	});
});

describe("Operation FoldingState", () => {
	test("reports a final assistant only when the raw response and progress agree uniquely", () => {
		const state = new FoldingState("go", 0, 4096);
		const response = fauxAssistantMessage("same answer", { timestamp: 19 });
		const model = { provider: response.provider, id: response.model };
		const finished: TranscriptProgress = {
			type: "item_finished",
			item: {
				id: "assistant-19",
				role: "assistant",
				status: "complete",
				timestamp: 19,
				content: [fauxText("same answer")],
				model,
				stopReason: "stop",
			},
		};
		state.observeTrace({ kind: "response", callIndex: 1, model, message: response });
		state.observeProgress(finished);
		expect(state.report("different").finalAssistant).toEqual({ status: "unknown" });
		expect(state.report("same answer").finalAssistant).toMatchObject({ status: "matched", callIndex: 1 });
		state.observeProgress(finished);
		expect(state.report("same answer").finalAssistant).toEqual({ status: "unknown" });
	});

	test("does not copy known execution credentials into progress reports or cards", () => {
		const state = new FoldingState("go", 0, 4096, (text) => text.includes("fixture-only-secret"));
		const raw: Message[] = [user("go")];
		state.render(raw);
		for (let n = 0; n < 6; n++) {
			const text = n === 0 ? "PROGRESS: fixture-only-secret" : n === 1 ? "STALE: 0" : "";
			raw.push(...step(n, text));
			const view = state.render(raw);
			if (n === 5) {
				expect(JSON.stringify(view)).not.toContain("fixture-only-secret");
				expect(state.report().folding.foldedSteps).toEqual([0]);
			}
		}
		expect(state.report().progress).toEqual([]);
		expect(state.report("credential fixture-only-secret").finalContainsKnownSecret).toBe(true);
	});

	test.each([REFOLD_PROTOCOL_VERSION, REFOLD_TWO_LINE_VERSION] as const)("matches the 0–11 atomic vector for %s", (version) => {
		const inherited = [user("same input"), ...step(-1, "STALE: 0")];
		const raw = [...inherited, user("same input")];
		const state = new FoldingState("same input", inherited.length, 65_536, undefined, undefined, version);
		expect(state.render(structuredClone(raw))).toEqual(raw);
		const stale = ["", "0", "", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
		const folds = [
			[],
			[],
			[],
			[],
			[],
			[0, 2],
			[0, 2],
			[0, 2],
			[0, 2, 3, 4, 5],
			[0, 2, 3, 4, 5],
			[0, 2, 3, 4, 5],
			[0, 2, 3, 4, 5, 6, 7, 8],
		];
		const boundaries = [0, 0, 0, 0, 0, 3, 3, 3, 6, 6, 6, 9];
		let previousView: ReturnType<FoldingState["render"]> = [];
		let existingCards: Message[] = [];
		for (const [n, refs] of stale.entries()) {
			const text = n === 2 ? "" : `PROGRESS: scan ${n}${refs ? `\nSTALE: ${refs}` : ""}`;
			raw.push(...step(n, text, n === 0 ? ["logs", "alarms"] : ["lookup"]));
			const original = structuredClone(raw);
			const view = state.render(raw);
			expect(raw).toEqual(original);
			expect(view.slice(0, inherited.length + 1)).toEqual(original.slice(0, inherited.length + 1));
			expect(state.report().folding).toMatchObject({
				stepCount: n + 1,
				boundary: boundaries[n],
				foldedSteps: folds[n],
			});
			const expectedIds = raw.flatMap((message) =>
				message.role === "toolResult" &&
				!folds[n].includes(Number(message.toolCallId.split("-").slice(1, -1).join("-")))
					? [message.toolCallId]
					: [],
			);
			const actualIds = view.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : []));
			expect(actualIds).toEqual(expectedIds);
			const calls = view.flatMap((message) =>
				message.role === "assistant"
					? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
					: [],
			);
			expect(calls).toEqual(actualIds);
			const cards = view.filter(
				(message) =>
					message.role === "user" &&
					typeof message.content === "string" &&
					message.content.startsWith("[context-manager]"),
			) as Message[];
			expect(cards.slice(0, existingCards.length)).toEqual(existingCards);
			existingCards = cards;
			if (n > 0 && boundaries[n] === boundaries[n - 1])
				expect(view.slice(0, previousView.length)).toEqual(previousView);
			previousView = view;
		}
		expect(state.report().folding.missingProgress).toBe(1);
		expect(state.report().progress.find(({ step }) => step === 2)).toBeUndefined();
		expect(existingCards[1]).toMatchObject({ content: expect.stringContaining("no PROGRESS") });
		expect(previousView.some((message) => message.role === "toolResult" && message.toolCallId === "call-1-0")).toBe(
			true,
		);
	});

	test("Handoff-only validates tool history without labels, folding, or interpreting control-like text", () => {
		const raw = [user("go")];
		const state = new FoldingState("go", 0, 4096, undefined, undefined, HANDOFF_ONLY_VERSION);
		expect(state.render(raw)).toBe(raw);
		const transcript: Message[] = [...raw];
		for (let n = 0; n < 6; n++) {
			transcript.push(...step(n, n === 1 ? "PROGRESS: a business field\nSTALE: 0" : ""));
			expect(state.render(transcript)).toBe(transcript);
		}
		expect(state.report()).toMatchObject({
			protocolVersion: HANDOFF_ONLY_VERSION, progress: [], toolHistory: "complete",
			folding: { stepCount: 6, boundary: 0, foldedCount: 0 },
		});
		expect(state.readStep(0, transcript)).toEqual({ status: "protected" });
	});

	test.each(["missing", "duplicate-result", "duplicate-call", "wrong-id", "wrong-name"])(
		"protects a %s pair and halts contiguous completion",
		(kind) => {
			const raw: Message[] = [user("go")];
			const state = new FoldingState("go", 0, 65_536);
			state.render(raw);
			const [assistant, first, second] = step(0, "PROGRESS: check", ["lookup", "logs"]);
			if (kind === "duplicate-call" && assistant.role === "assistant") {
				assistant.content.push(fauxToolCall("lookup", {}, { id: first.toolCallId }));
			}
			raw.push(assistant, first);
			if (kind !== "missing") {
				raw.push(
					kind === "duplicate-result"
						? first
						: kind === "wrong-id"
							? { ...second, toolCallId: "unexpected" }
							: kind === "wrong-name"
								? { ...second, toolName: "unexpected" }
								: second,
				);
			}
			expect(state.render(raw)).toEqual(raw);
			for (let n = 1; n < 8; n++) {
				raw.push(...step(n, n === 1 ? "STALE: 0" : ""));
				state.render(raw);
			}
			expect(state.report().folding).toMatchObject({
				stepCount: 8,
				boundary: 0,
				foldedSteps: [],
				protectedStale: 1,
			});
		},
	);

	test("completes a partial tail without renumbering, and accepts only previously shown results", () => {
		const raw: Message[] = [user("go")];
		const state = new FoldingState("go", 0, 65_536);
		state.render(raw);
		const [assistant, first, second] = step(0, "", ["lookup", "logs"]);
		raw.push(assistant, first);
		expect(state.render(raw)).toEqual(raw);
		expect(state.readStep(0, raw)).toEqual({ status: "incomplete" });
		raw.push(second, ...step(1, "STALE: 0"));
		state.render(raw);
		expect(state.readStep(0, raw)).toEqual({ status: "shown" });
		expect(state.readStep(100, raw)).toEqual({ status: "invalid" });
		expect(state.report().folding).toMatchObject({ stepCount: 2, protectedStale: 1 });
		raw.push(...step(2, "STALE: nonsense,0,3"));
		state.render(raw);
		for (let n = 3; n < 6; n++) {
			raw.push(...step(n));
			state.render(raw);
		}
		expect(state.report().folding).toMatchObject({ boundary: 3, foldedSteps: [0], invalidStale: 1, outOfWindow: 1 });
	});

	test.each([
		{ isError: true },
		{ details: { resultTruncated: true } },
		{ details: { recoverable: false } },
		{ details: { requiresFollowUp: true } },
		{ details: { status: "retrying" } },
		{ addedToolNames: ["late_tool"] },
		{ content: [{ type: "text", text: "X".repeat(6000) }] },
	] satisfies Partial<ToolResultMessage>[])("protects a complete group with %j", (override) => {
		const state = new FoldingState("go", 0, 4096);
		const raw: Message[] = [user("go")];
		state.render(raw);
		const [assistant, result] = step(0);
		raw.push(assistant, { ...result, ...override });
		state.render(raw);
		let view = state.render(raw);
		for (let n = 1; n <= 5; n++) {
			raw.push(...step(n, n === 1 ? "STALE: 0" : n === 2 ? "STALE: 1" : ""));
			view = state.render(raw);
		}
		expect(state.report().folding).toMatchObject({ boundary: 3, protectedStale: 1, foldedSteps: [1] });
		expect(state.readStep(0, raw)).toEqual({ status: "protected" });
		expect(
			view.find((message) => message.role === "toolResult" && message.toolCallId === result.toolCallId),
		).toMatchObject({ content: [{ type: "text", text: "[step 0]" }, ...(override.content ?? result.content)] });
	});

	test("fails open for a missing input anchor, malformed tool order, or a hook exception", () => {
		const state = new FoldingState("go", 0, 4096);
		const badAnchor = [user("inherited text only")];
		expect(state.render(badAnchor)).toBe(badAnchor);
		expect(state.report().folding.degradedReason).toBe("input_anchor_mismatch");
		const broken = new FoldingState("go", 0, 4096);
		const raw: Message[] = [user("go")];
		broken.render(raw);
		raw.push(step(0)[1]);
		expect(broken.render(raw)).toBe(raw);
		expect(broken.report().folding.degradedReason).toBe("malformed_tool_order");
		const throwing = new FoldingState("go", 0, 4096);
		throwing.render([user("go")]);
		const result = step(0)[1];
		result.details = { big: 1n };
		const unsupported = [user("go"), step(0)[0], result];
		expect(throwing.render(unsupported)).toBe(unsupported);
		expect(throwing.report().folding.degradedReason).toBe("hook_error");
	});

	test.each(["shorten", "replace", "reorder"])("turns off Folding after a context %s", (change) => {
		const state = new FoldingState("go", 0, 65_536);
		const raw: Message[] = [user("go")];
		state.render(raw);
		for (let n = 0; n < 7; n++) {
			raw.push(...step(n, n > 0 ? `STALE: ${n - 1}` : ""));
			state.render(raw);
		}
		const rebuilt = raw.slice();
		if (change === "shorten") rebuilt.splice(1, 2);
		if (change === "replace") rebuilt[2] = { ...step(0)[1], content: [{ type: "text", text: "rebuilt" }] };
		if (change === "reorder") [rebuilt[1], rebuilt[2]] = [rebuilt[2], rebuilt[1]];
		expect(state.readStep(0, raw).status).toBe("restored");
		expect(state.readStep(0, rebuilt)).toEqual({ status: "mapping_invalid" });
		expect(state.render(rebuilt)).toBe(rebuilt);
		expect(state.render(raw)).toBe(raw);
		expect(state.report().folding).toMatchObject({
			degradedReason: "message_prefix_changed",
			boundary: 3,
			stepCount: 7,
			foldedSteps: [0, 1, 2],
		});
	});

	test("reports bounded detached progress and references that survive cleanup", () => {
		const state = new FoldingState("go", 0, 65_536);
		const raw: Message[] = [user("go")];
		state.render(raw);
		for (let n = 0; n < 33; n++) {
			raw.push(...step(n, `PROGRESS: ${"a".repeat(300)}\nSTALE: ${n === 0 ? "none" : n - 1}`));
			state.render(raw);
		}
		const report = state.report();
		expect(report.progress).toHaveLength(20);
		expect(report.progress[0]).toEqual({ step: 13, text: "a".repeat(240) });
		expect(report.folding.foldedSteps).toHaveLength(20);
		expect(report.finalAssistant).toEqual({ status: "unknown" });
		expect(JSON.stringify(report)).not.toMatch(/tool arguments|long payload/);
		state.close();
		expect(state.report().progress).toEqual([]);
		expect(state.render(raw)).toBe(raw);
		expect(report.progress).toHaveLength(20);
	});
});
