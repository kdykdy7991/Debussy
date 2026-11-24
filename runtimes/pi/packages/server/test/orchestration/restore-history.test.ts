import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { __testing as agentProgress } from "../../src/coding-agent/progress-adapter.ts";
import type {
	HistoryReader,
	HistoryRef,
	HistoryRow,
	WithHistoryAccess,
} from "../../src/orchestration/context-folding/history-ref.ts";
import { contentBytes, type RecoveryBlock } from "../../src/orchestration/context-folding/recovery-content.ts";
import { createRestoreHistoryTool, HistoryRecovery } from "../../src/orchestration/context-folding/restore-history.ts";

const operationId = randomUUID();
const ref: HistoryRef = { kind: "history", operationId, sequenceStart: "1", sequenceEnd: "20" };
const step = (n: number) => ({
	status: "restored" as const,
	content: [{ type: "text" as const, text: `source step ${n}` }],
});
const ready = () => true;

function fixture(read: HistoryReader = async () => undefined, limit = 65_536, controller = new AbortController()) {
	const access: WithHistoryAccess = async (_signal, work) => work(read);
	const recovery = new HistoryRecovery(access, controller.signal, limit);
	return {
		recovery,
		controller,
		run: (id: string, items: Parameters<HistoryRecovery["restore"]>[1]) => recovery.restore(id, items, step, ready),
	};
}

test("strict Tool Schema and runtime preparation reject mixed, extra, missing, wrong-type and too-many arguments", () => {
	const { recovery } = fixture();
	const tool = createRestoreHistoryTool(recovery, step, ready);
	expect(tool.parameters).toMatchObject({
		type: "object",
		required: ["items"],
		additionalProperties: false,
		properties: {
			items: {
				minItems: 1,
				maxItems: 10,
				items: {
					anyOf: [
						{ required: ["step"], additionalProperties: false },
						{ required: ["ref"], additionalProperties: false },
					],
				},
			},
		},
	});
	expect(tool.prepareArguments?.({ items: [{ step: 0 }, { ref: "h_example" }] })).toEqual({
		items: [{ step: 0 }, { ref: "h_example" }],
	});
	for (const args of [
		{ items: [], taskId: "other" },
		{ items: [{ step: 0, ref: "h_example" }] },
		{ items: [{ ref: "h_example", operationId }] },
		{ items: [{ step: "0" }] },
		{ items: [{ step: -1 }] },
		{ items: Array.from({ length: 11 }, () => ({ step: 0 })) },
		{ items: [{ ref: "x".repeat(81) }] },
		{ items: [{}] },
	])
		expect(() => tool.prepareArguments?.(args)).toThrow("invalid:");
});

test("same-turn calls reserve a Step once and release it when Pi changes or rejects the result", async () => {
	const { recovery, run } = fixture();
	const [first, second] = await Promise.all([run("a", [{ step: 0 }, { step: 0 }]), run("b", [{ step: 0 }])]);
	expect(first).toEqual([
		{ type: "text", text: "1. restored\n2. shown" },
		{ type: "text", text: "source step 0" },
	]);
	expect(second).toEqual([{ type: "text", text: "1. shown" }]);
	expect(recovery.report().restoredSteps).toBe(0);
	recovery.observeResult("a", [{ type: "text", text: "replacement" }], false);
	recovery.observeResult("b", second, false);
	expect(recovery.report()).toMatchObject({ restoredSteps: 0, statuses: { unavailable: 1 } });
	const retry = await run("c", [{ step: 0 }]);
	expect(JSON.stringify(retry)).toContain("source step 0");
	recovery.observeResult("c", retry, false);
	expect(await run("d", [{ step: 0 }])).toEqual([{ type: "text", text: "1. shown" }]);
	expect(recovery.report()).toMatchObject({ requests: 4, restoredSteps: 1, restoredEvents: 0, recent: [{ step: 0 }] });
});

test("only the versioned Router progress adapter carries confirmed truncation metadata", () => {
	const completed = {
		type: "tool_execution_end",
		toolCallId: "old",
		toolName: "lookup",
		isError: false,
		result: {
			content: [{ type: "text", text: "retained prefix" }],
			details: { resultTruncated: true, internal: "secret" },
		},
	} as const satisfies Parameters<typeof agentProgress.convertEvent>[0];
	const clock = vi.spyOn(Date, "now").mockReturnValue(123);
	try {
		const ordinary = agentProgress.convertEvent(completed);
		const router = agentProgress.convertEvent(completed, true);
		const unknown = agentProgress.convertEvent({ ...completed, result: { ...completed.result, details: {} } }, true);
		expect(router).toMatchObject({ item: { details: { resultTruncated: true }, content: completed.result.content } });
		expect(JSON.stringify(router)).not.toContain("secret");
		expect(ordinary).toEqual(unknown);
	} finally {
		clock.mockRestore();
	}
});

test("handle pages preserve order, dedupe across aliases and count at most ten units per call", async () => {
	const read = vi.fn<HistoryReader>(async (_ref, after) =>
		Array.from(
			{ length: 14 },
			(_, i): HistoryRow => ({
				sequence: String(i + 1),
				event_type: "assistant.message",
				valid: true,
				payload: { text: `source #${i + 1}` },
			}),
		)
			.filter((row) => Number(row.sequence) > Number(after))
			.slice(0, 11),
	);
	const { recovery, run } = fixture(read);
	const a = recovery.issue(ref);
	const b = recovery.issue(ref);
	expect(a).not.toBe(b);
	const first = await run("a", [{ ref: a }, { ref: b }]);
	expect(first[0]).toMatchObject({ text: "1. cap\n2. cap" });
	expect(first.filter((block) => block.type === "text" && block.text.startsWith("source #"))).toHaveLength(10);
	expect(recovery.report().samples?.[0]).toMatchObject({ statuses: { cap: 2 }, preparedUnits: 10, delivery: "unconfirmed" });
	recovery.observeResult("a", first, false);
	const second = await run("b", [{ ref: a }, { ref: b }]);
	expect(
		second
			.filter((block) => block.type === "text" && block.text.startsWith("source #"))
			.map((block) => (block as { text: string }).text),
	).toEqual(["source #11", "source #12", "source #13", "source #14"]);
	recovery.observeResult("b", second, false);
	expect(recovery.report().restoredEvents).toBe(14);
	expect(await run("c", [{ ref: a }, { ref: b }])).toEqual([{ type: "text", text: "1. shown\n2. shown" }]);
	recovery.close();
	const next = fixture(read);
	expect(next.recovery.issue(ref)).not.toBe(a);
	expect(await next.run("new", [{ ref: a }])).toEqual([{ type: "text", text: "1. invalid" }]);
});

test.each([1024, 131_072])("honors the smaller runtime and 64 KiB limits (%s)", async (limit) => {
	const read = vi.fn<HistoryReader>(async (_ref, after) =>
		after
			? []
			: [
					{
						sequence: "1",
						event_type: "tool.result",
						valid: true,
						payload: { content: [{ type: "text", text: "X".repeat(70_000) }] },
					},
					{
						sequence: "2",
						event_type: "tool.result",
						valid: true,
						payload: { truncated: true, content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
					},
					{
						sequence: "3",
						event_type: "tool.result",
						valid: true,
						payload: { isError: true, content: [{ type: "text", text: "MCP_RESULT_BLOCKED" }] },
					},
				],
	);
	const { recovery, run } = fixture(read, limit);
	const handle = recovery.issue(ref);
	const content = await run("a", [{ ref: handle }]);
	expect(read).toHaveBeenCalledWith(ref, null, Math.min(limit, 65_536));
	expect(contentBytes(content)).toBeLessThanOrEqual(Math.min(limit, 65_536));
	expect(content[0]).toEqual({ type: "text", text: "1. oversized" });
	expect(content).toContainEqual({ type: "image", mimeType: "image/png", data: "AAAA" });
	expect(JSON.stringify(content)).toMatch(/truncated.*Saved error only.*MCP_RESULT_BLOCKED/s);
	expect(JSON.stringify(content)).not.toContain("XXXXXXXXXX");
	expect(recovery.report()).toMatchObject({
		restoredEvents: 0, returnedBytes: 0, unconfirmedCalls: 1,
		samples: [{ statuses: { oversized: 1 }, preparedUnits: 2, delivery: "unconfirmed" }],
	});
	recovery.observeResult("a", content, false);
	recovery.observeResult("a", content, false);
	expect(recovery.report()).toMatchObject({
		restoredEvents: 2, returnedBytes: contentBytes(content), confirmedCalls: 1, unconfirmedCalls: 0,
		samples: [{ statuses: { oversized: 1 }, readAttempts: 1, preparedUnits: 2, delivery: "confirmed", returnedBytes: contentBytes(content) }],
	});
	expect(await run("b", [{ ref: handle }])).toEqual([{ type: "text", text: "1. shown" }]);
	expect(read).toHaveBeenLastCalledWith(ref, "3", Math.min(limit, 65_536));
});

test("retains bounded recovery samples without changing confirmed counters", async () => {
	const { recovery, run } = fixture(async () => []);
	for (let i = 0; i < 40; i++) {
		const result = await run(`recent-${i}`, [{ step: i }]);
		recovery.observeResult(`recent-${i}`, result, false, i + 1, 0);
	}
	const report = recovery.report();
	expect(report).toMatchObject({ requests: 40, confirmedCalls: 40, restoredSteps: 40, omittedSamples: 8, omittedSources: 20 });
	expect(report.samples).toHaveLength(32);
	expect(report.samples?.at(0)).toMatchObject({ callIndex: 9, sources: [{ step: 8 }] });
});

test("abort, denied scope and unknown or uncommitted refs never consume originals", async () => {
	const read = vi.fn<HistoryReader>(async () => undefined);
	const { recovery, run, controller } = fixture(read);
	const handle = recovery.issue(ref);
	const invalid = await run("invalid", [{ ref: handle }, { ref: "unknown" }]);
	expect(invalid).toEqual([{ type: "text", text: "1. invalid\n2. invalid" }]);
	expect(recovery.report().statuses).toMatchObject({ invalid: 1, not_committed: 1 });
	expect(recovery.report().samples?.[0]).toMatchObject({ requested: { current: 0, history: 2 }, readAttempts: 1,
		statuses: { invalid: 1, not_committed: 1 }, preparedUnits: 0 });
	controller.abort();
	expect(await run("abort", [{ step: 0 }])).toEqual([{ type: "text", text: "1. denied" }]);
	const noAccess = new HistoryRecovery(async () => undefined, new AbortController().signal, 1024);
	const readStep = vi.fn<(n: number) => ReturnType<typeof step>>(step);
	expect(await noAccess.restore("denied", [{ step: 0 }], readStep, ready)).toEqual([
		{ type: "text", text: "1. denied" },
	]);
	expect(readStep).not.toHaveBeenCalled();
	expect(noAccess.report().restoredSteps).toBe(0);
});

test("late denial rolls back staged delivery and cursor movements", async () => {
	const results: HistoryRow[] = [
		{ sequence: "1", event_type: "assistant.message", valid: true, payload: { text: "retained" } },
	];
	let grant = false;
	const access: WithHistoryAccess = async (_signal, work) => {
		const staged = await work(async () => results);
		return grant ? staged : undefined;
	};
	const recovery = new HistoryRecovery(access, new AbortController().signal, 4096);
	const handle = recovery.issue(ref);
	const request = [{ ref: handle }, { step: 0 }];
	const denied = await recovery.restore("denied", request, step, ready);
	recovery.observeResult("denied", denied, false);
	expect(denied).toEqual([{ type: "text", text: "1. denied" }]);
	grant = true;
	const returned = await recovery.restore("granted", request, step, ready);
	expect(returned).toEqual(
		expect.arrayContaining([
			{ type: "text", text: "retained" },
			{ type: "text", text: "source step 0" },
		] satisfies RecoveryBlock[]),
	);
});
