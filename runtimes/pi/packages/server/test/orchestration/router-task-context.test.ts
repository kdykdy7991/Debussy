import { expect, test, vi } from "vitest";
import {
	estimateActualInitialRequest,
	estimateInitialRequest,
	projectTaskContext,
	type TaskContextPlan,
} from "../../src/orchestration/router-task-context.ts";
import type { RestoredTranscriptMessage } from "../../src/runtime/context-restore.ts";

type Operation = TaskContextPlan["operations"][number];
const envelope = {
	systemPrompt: "Effective system prompt",
	tools: [],
	contextWindow: 30_000,
	maxTokens: 300,
	restoreAvailable: true,
};
const issuer = vi.fn(() => `h_${"x".repeat(24)}`);
const text = (role: "user" | "assistant", value: string): RestoredTranscriptMessage => ({
	role,
	content: [{ type: "text", text: value }],
});
function operation(n: number, conclusion = "conclusion ".repeat(30)): Operation {
	return {
		id: String(n),
		input: `previous input ${n}`,
		state: "completed",
		ordinal: n,
		handoff: {
			sequence: String(n + 2),
			data: {
				schemaVersion: 1,
				mode: "replace",
				conclusion,
				progress: [],
				constraints: [],
				openItems: [],
				evidenceRefs: [],
				limitations: [],
				readBackRange: { sequenceStart: String(n), sequenceEnd: String(n + 1) },
			},
		},
	};
}
const fixture = (operations: Operation[], original = "original") => ({
	operations,
	readOriginals: vi.fn(
		async (ids: readonly string[]) => new Map(ids.map((id) => [id, [text("assistant", original)]])),
	),
});
const lines = (messages: readonly RestoredTranscriptMessage[] = []) =>
	messages.map((message) => (message.content[0]?.type === "text" ? message.content[0].text : ""));

test("keeps input and projections ordered; only original fallback rows are loaded", async () => {
	const stale = { ...operation(2), handoff: undefined };
	const plan = fixture([operation(1), stale, operation(3), operation(4), operation(5)]);
	const { history, budget, diagnostics } = await projectTaskContext(plan, "current input", envelope, 30_000, issuer);
	expect(budget).toMatchObject({ full: 3, index: 1, original: 1 });
	expect(plan.readOriginals).toHaveBeenCalledWith(["2"]);
	const messages = lines(history?.transcript);
	expect(messages.filter((line) => line.startsWith("previous input"))).toEqual(
		[1, 2, 3, 4, 5].map((i) => `previous input ${i}`),
	);
	expect(messages[1]).toContain("handoff-index");
	expect(messages[3]).toBe("original");
	expect(messages).not.toContain("current input");
	expect(messages[1]).not.toContain("sequenceStart");
	expect(diagnostics.inheritance.slice(0, 2)).toMatchObject([
		{ operationSequence: 1, mode: "index", source: "handoff", trigger: "full_limit" },
		{ operationSequence: 2, mode: "original", source: "raw_history", reason: "no_handoff" },
	]);
});

test("limits the index to 32 records without silently dropping input", async () => {
	const many = Array.from({ length: 35 }, (_, i) => operation(i + 1));
	const max = await projectTaskContext(fixture(many), "input", envelope, 30_000, issuer);
	expect(max.budget).toMatchObject({ index: 32, full: 3 });
	expect(max.history?.transcript).toHaveLength(70);
	const over = await projectTaskContext(fixture([...many, operation(36)]), "input", envelope, 30_000, issuer);
	expect(over.budget).toMatchObject({ index: 33, estimated: null, reason: "index_limit" });
	expect(over.history).toBeUndefined();
});

test("keeps an adopted Handoff visible when the report omits older raw history choices", async () => {
	const originals = Array.from({ length: 65 }, (_, index) => ({ ...operation(index + 2), handoff: undefined }));
	const { history, diagnostics } = await projectTaskContext(
		fixture([operation(1), ...originals]),
		"input",
		envelope,
		30_000,
		issuer,
	);
	expect(history).toBeDefined();
	expect(diagnostics.omittedInheritance).toBe(2);
	expect(diagnostics.inheritance).toHaveLength(64);
	expect(diagnostics.inheritance[0]).toMatchObject({ operationSequence: 1, source: "handoff", mode: "full" });
	expect(diagnostics.inheritance[1]?.operationSequence).toBe(4);
});

test("reduces the oldest full projections under budget pressure and retains necessary constraints via original history", async () => {
	const a = operation(1, "a".repeat(2000));
	const b = operation(2, "b".repeat(2000));
	const c = operation(3, "c".repeat(2000));
	const projected = await projectTaskContext(fixture([a, b, c]), "input", envelope, 1550, issuer);
	expect(projected.budget.index).toBeGreaterThan(0);
	expect(projected.history).toBeDefined();
	expect(projected.diagnostics.originalBaselineEstimate).toBeNull();
	expect(projected.diagnostics.attempts[0]).toMatchObject({ full: 3, index: 0, reason: "tokens" });
	expect(projected.diagnostics.attempts.at(-1)).toEqual(projected.budget);
	expect(projected.diagnostics.attempts.at(-1)?.estimated).toBeLessThan(
		projected.diagnostics.attempts[0].estimated ?? 0,
	);
	expect(lines(projected.history?.transcript)[1]).toContain("handoff-index");
	expect(projected.diagnostics.inheritance[0]).toMatchObject({ mode: "index", trigger: "token_budget" });
	const protectedOperation: Operation = {
		...a,
		handoff: a.handoff && {
			...a.handoff,
			data: { ...a.handoff.data, constraints: ["required constraint outside the excerpt"] },
		},
	};
	const plan = fixture([protectedOperation, b, c, operation(4)], "required original");
	const keep = await projectTaskContext(plan, "input", envelope, 30_000, issuer);
	expect(keep.budget).toMatchObject({ full: 3, original: 1, index: 0 });
	expect(lines(keep.history?.transcript)).toContain("required original");
	expect(keep.diagnostics.inheritance[0]).toMatchObject({
		mode: "original",
		source: "raw_history",
		reason: "required_fields",
		trigger: "full_limit",
	});
	const budgetFallback = await projectTaskContext(
		fixture([protectedOperation, b, c]),
		"input",
		envelope,
		1550,
		issuer,
	);
	expect(budgetFallback.history).toBeDefined();
	expect(budgetFallback.diagnostics.inheritance[0]).toMatchObject({
		mode: "original",
		source: "raw_history",
		reason: "required_fields",
		trigger: "token_budget",
	});
});

test("budgets required original history when restoration is unavailable and refuses oversized input", async () => {
	const withoutRestore = { ...envelope, restoreAvailable: false };
	const plan = fixture([operation(1)], "x".repeat(10000));
	const replacement = await projectTaskContext(plan, "input", envelope, 1400, issuer);
	expect(replacement.budget).toMatchObject({ full: 1, index: 0, original: 0 });
	expect(replacement.history).toBeDefined();
	const fallback = await projectTaskContext(plan, "input", withoutRestore, 1400, issuer);
	expect(fallback.budget).toMatchObject({ full: 0, index: 0, original: 1, reason: "tokens" });
	expect(fallback.history).toBeUndefined();
	expect(fallback.diagnostics.inheritance[0]).toMatchObject({
		mode: "original",
		source: "raw_history",
		reason: "restore_unavailable",
		handoffMode: "replace",
	});
	const input = await projectTaskContext(fixture([]), "x".repeat(5000), envelope, 1000, issuer);
	expect(input.budget).toMatchObject({ reason: "tokens" });
	expect(input.history).toBeUndefined();
});

test("retains failed and canceled inputs while excluding their original output", async () => {
	const plan = fixture([
		{ ...operation(1), handoff: undefined, state: "failed" },
		{ ...operation(2), handoff: undefined, state: "canceled" },
		operation(3),
	]);
	const { history } = await projectTaskContext(plan, "current input", envelope, 30_000, issuer);
	expect(plan.readOriginals).not.toHaveBeenCalled();
	expect(lines(history?.transcript).slice(0, 4)).toEqual([
		"previous input 1",
		"前序执行失败，其部分输出未提交到 Context。",
		"previous input 2",
		"前序输入已取消。",
	]);
});

test("reserves output, tool schema and system prompt; counts image blocks with Pi heuristics", () => {
	const counts = { full: 0, index: 0, original: 0 };
	const bare = estimateInitialRequest(envelope, 10, 25_000, counts);
	const options = {
		...envelope,
		systemPrompt: "x".repeat(400),
		tools: [
			{
				name: "lookup",
				description: "context schema",
				parameters: { type: "object", description: "x".repeat(400) },
			},
		],
	};
	const tools = estimateInitialRequest(options, 10, 25_000, counts);
	expect(tools.runtimeOverhead).toBeGreaterThan(bare.runtimeOverhead);
	expect(tools.budget).toBe(25_000 - tools.runtimeOverhead - 300 - tools.safetyMargin);
	const unknown = estimateInitialRequest(
		{ ...envelope, contextWindow: undefined, maxTokens: undefined },
		10,
		25_000,
		counts,
	);
	expect(unknown).toMatchObject({ outputReserve: 8192, modelMetadataFallback: true });
	const image = estimateActualInitialRequest(
		{
			...options,
			messages: [
				{
					role: "user",
					timestamp: 0,
					content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
				},
			],
		},
		25_000,
		tools,
	);
	expect(image.estimated).toBeGreaterThan(100);
});
