import { OperationOverviewCard } from "../../src/admin/pages/router-execution-detail.tsx";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import wire from "../../../../../../specs/005-context-management/evidence/context-management-v13-wire.json";
import type { AaasKeysApi } from "../../src/admin/api/aaas-keys-api.ts";
import { formatBeijingMillis } from "../../src/admin/beijing-time.ts";
import { annotateRouterContext } from "../../src/admin/pages/router-context-model.ts";
import { buildRouterExecutionRecords } from "../../src/admin/pages/router-execution-records.tsx";
import { RouterExecutionWorkbench } from "../../src/admin/pages/router-execution-workbench.tsx";
import { RouterLlmContextPanel } from "../../src/admin/pages/router-llm-context-panel.tsx";
import type { RouterHistoryEvent, RouterTrajectoryCall } from "../../src/admin/pages/router-operation-trajectory.tsx";

import { RouterTaskWorkbench } from "../../src/admin/pages/router-task-workbench.tsx";

type WireCall = { callIndex: number; observed: { messages: { role: string; text: string }[] } };
const evidenceCalls = (wire as unknown as { folding: { calls: WireCall[] } }).folding.calls;
const seventh = evidenceCalls.find((call) => call.callIndex === 7);
if (!seventh) throw new Error("真实证据缺少 Call #7");

const request = {
	systemPrompt: "",
	messages: seventh.observed.messages.map((message, index) =>
		message.role === "tool"
			? {
					role: "toolResult",
					toolCallId: `wire-${index}`,
					toolName: "lookup",
					content: [{ type: "text", text: message.text }],
					timestamp: index,
				}
			: { role: message.role, content: [{ type: "text", text: message.text }], timestamp: index },
	),
};

const call: RouterTrajectoryCall = {
	id: "model:wire-7",
	kind: "model",
	name: "Qwen",
	call_index: 7,
	started_at: "2026-11-23T01:59:49.215Z",
	ended_at: "2026-11-23T01:59:51.215Z",
	duration_ms: 2000,
	outcome: "response_recorded",
	error_code: null,
	mcp_server_id: null,
	mcp_revision: null,
};

const operation = {
	sequence: 1,
	input: "运行请求",
	result: null,
	queued_at: "2026-11-22T15:59:59.990Z",
	ended_at: null,
};

function historyEvent(sequence: number, type: string, created_at: string, payload: unknown = {}): RouterHistoryEvent {
	return {
		sequence: String(sequence),
		operation_id: "operation",
		type,
		summary: null,
		context_committed: null,
		created_at,
		payload,
	};
}

const accepted = historyEvent(2, "operation.accepted", "2026-11-22T15:59:59.990Z");
const queued = historyEvent(3, "operation.queued", "2026-11-22T15:59:59.990Z", { queue: "example" });
const started = historyEvent(4, "operation.started", "2026-11-22T16:00:00.049Z");

test("a contiguous preparation group spans midnight and retains the original events and payloads", () => {
	const input = {
		...historyEvent(1, "user.message", accepted.created_at, { text: operation.input }),
		summary: operation.input,
	};
	const { records } = buildRouterExecutionRecords(operation, [], [started, input, accepted, queued]);
	expect(records.map((record) => record.kind)).toEqual(["user_input", "preparation"]);
	expect(records[0]?.events).toEqual([input]);
	expect(records[1]).toMatchObject({
		title: "执行准备",
		preview: "请求已受理 → 已入队 → 开始执行",
		time: accepted.created_at,
		completedAt: started.created_at,
		durationMs: 59,
		events: [accepted, queued, started],
	});
});

test("milestones at the same millisecond keep their event order and show a zero duration", () => {
	const events = [accepted, queued, { ...started, created_at: accepted.created_at }];
	const { records } = buildRouterExecutionRecords(operation, [], events);
	expect(records[1]).toMatchObject({ kind: "preparation", durationMs: 0, events });
});

test.each([
	["missing event", [accepted, started]],
	["sequence gap", [accepted, queued, { ...started, sequence: "5" }]],
	["out-of-order sequence", [{ ...accepted, sequence: "3" }, { ...queued, sequence: "2" }, started]],
	["out-of-order timestamp", [accepted, { ...queued, created_at: "2026-11-22T16:00:00.050Z" }, started]],
	["different operation", [accepted, { ...queued, operation_id: "another" }, started]],
	["duplicate milestone", [accepted, queued, started, { ...started, sequence: "5" }]],
	[
		"interleaved business event",
		[accepted, queued, historyEvent(4, "context.fold", queued.created_at), { ...started, sequence: "5" }],
	],
] as const)("preparation events stay independent with %s", (_description, events) => {
	const { records } = buildRouterExecutionRecords(operation, [], events);
	expect(records.some((record) => record.kind === "preparation")).toBe(false);
	expect(records.flatMap((record) => record.events ?? [])).toHaveLength(events.length);
});

test("a trace call between queued and started also keeps the preparation events independent", () => {
	const { records } = buildRouterExecutionRecords(
		operation,
		[{ ...call, started_at: "2026-11-22T16:00:00.000Z" }],
		[accepted, queued, started],
	);
	expect(records.map((record) => record.kind)).toEqual([
		"user_input",
		"lifecycle",
		"lifecycle",
		"llm_call",
		"lifecycle",
	]);
});

test("completion is associated with the final answer and keeps the original final message and event", () => {
	const ended_at = "2026-11-22T16:00:00.070Z";
	const answer = {
		...historyEvent(5, "assistant.message", ended_at, { text: "完成" }),
		summary: "完成",
		context_committed: true,
	};
	const completed = historyEvent(6, "operation.completed", ended_at, { result: "完成" });
	const committed = historyEvent(7, "context.committed", ended_at, { sequence: "6" });
	const { records } = buildRouterExecutionRecords(
		{ ...operation, result: "完成", ended_at, status: "completed" },
		[],
		[committed, completed, answer],
	);
	expect(records.map((record) => record.kind)).toEqual(["user_input", "other", "final"]);
	expect(records[2]).toMatchObject({ status: "已完成", events: [answer, completed] });
	const standalone = buildRouterExecutionRecords({ ...operation, ended_at, status: "completed" }, [], [completed]);
	expect(standalone.records[1]).toMatchObject({ title: "执行完成", events: [completed] });
});

test.each([
	[
		"operation.failed",
		{ error: { code: "EXECUTION_TIMEOUT", message: "超出执行时限" } },
		"执行失败",
		"EXECUTION_TIMEOUT · 超出执行时限",
		true,
	],
	["operation.canceled", { reason: "PREDECESSOR_FAILED" }, "执行取消", "PREDECESSOR_FAILED", false],
	["operation.cancelled", { reason: "USER_CANCELED" }, "执行取消", "USER_CANCELED", false],
] as const)("%s shows its conclusion and reason before expansion", (type, payload, title, preview, abnormal) => {
	const event = historyEvent(4, type, started.created_at, payload);
	const { records } = buildRouterExecutionRecords(operation, [], [event]);
	expect(records[1]).toMatchObject({ kind: "outcome", title, preview, abnormal, events: [event] });
});

test("an Operation failure remains visible before the terminal history page has loaded", () => {
	const failed = { ...operation, ended_at: started.created_at, status: "failed", error: { code: "QUEUE_TIMEOUT" } };
	const { records } = buildRouterExecutionRecords(failed, [], [accepted, queued]);
	expect(records[3]).toMatchObject({
		key: "outcome",
		kind: "outcome",
		title: "执行失败",
		preview: "QUEUE_TIMEOUT",
		source: "operation",
	});
	const event = historyEvent(4, "operation.failed", started.created_at, { error: { code: "QUEUE_TIMEOUT" } });
	expect(buildRouterExecutionRecords(failed, [], [accepted, queued, event]).records[3]).toMatchObject({
		key: "outcome",
		source: "history",
		events: [event],
	});
});

test("the three-pane workbench renders the collapsed preparation and hides empty payloads", () => {
	const html = renderToStaticMarkup(
		<RouterExecutionWorkbench
			api={{} as AaasKeysApi}
			path="/trajectory"
			operation={operation}
			events={[accepted, queued, started]}
			operations={[]}
			historyError=""
			loadingHistory={false}
		/>,
	);
	expect(html).toContain("执行准备 · 59 ms");
	expect(html).toContain("请求已受理 → 已入队 → 开始执行");
	expect(html).toContain("2026-11-22 23:59:59.990 — 2026-11-23 00:00:00.049");
	expect(html).toContain("ReFold 与 Handoff");
	expect(html).toContain("实际 Context");
	expect(html).not.toContain("（无摘要）");
	expect(html).not.toContain("operation.accepted");
	expect(html).not.toContain("example");
});

test("execution records keep millisecond dates across a Beijing midnight boundary", () => {
	expect(formatBeijingMillis("2026-11-22T15:59:59.999Z")).toBe("2026-11-22 23:59:59.999");
	expect(formatBeijingMillis("2026-11-22T16:00:00.000Z")).toBe("2026-11-23 00:00:00.000");
	const operation = {
		sequence: 1,
		input: "跨日输入",
		result: "跨日结果",
		queued_at: "2026-11-22T15:59:59.999Z",
		ended_at: "2026-11-22T16:00:00.001Z",
	};
	const { records } = buildRouterExecutionRecords(
		operation,
		[],
		[
			{
				sequence: "4",
				operation_id: "operation",
				type: "context.fold",
				summary: null,
				context_committed: null,
				created_at: "2026-11-22T16:00:00.000Z",
			},
		],
	);
	expect(records.map((record) => [record.title, record.time])).toEqual([
		["用户输入", "2026-11-22T15:59:59.999Z"],
		["ReFold 折叠", "2026-11-22T16:00:00.000Z"],
		["最终回答", "2026-11-22T16:00:00.001Z"],
	]);
	expect(formatBeijingMillis(records[0]!.time)).toBe("2026-11-22 23:59:59.999");
	expect(formatBeijingMillis(records[2]!.time)).toBe("2026-11-23 00:00:00.001");
});

test("actual Qwen request evidence renders folding cards as trace messages", () => {
	const entries = annotateRouterContext(request);
	const card = entries.find((entry) => entry.marker === "fold");
	expect(card).toBeDefined();
	expect(card?.text).toContain("[context-manager] folded steps 0-2");
	const html = renderToStaticMarkup(
		<RouterLlmContextPanel
			calls={[call]}
			callIndex={7}
			context={{
				call_index: 7,
				model: "Qwen",
				started_at: "2026-11-23T01:59:49.215Z",
				completed_at: null,
				request,
				redacted: false,
				source: "orchestration_llm_calls.request_payload",
			}}
			loading={false}
			error=""
			onSelectCall={() => {}}
			onRetry={() => {}}
		/>,
	);
	expect(html).toContain("实际 Context");
	expect(html).toContain("Folding Card");
	expect(html).toContain("folded steps 0-2");
	expect(html).toContain('data-source="trace"');
});

test("selecting another operation keeps previously loaded group records in the Task ledger", () => {
	const operations = [1, 2, 3, 4].map((sequence) => ({ id: String(sequence), sequence, status: "completed" }));
	const details = new Map(
		operations.slice(0, 3).map((op) => [op.id, { ...operation, ...op, input: "分组输入-" + op.id }]),
	);
	for (const selected of ["1", "3"]) {
		const html = renderToStaticMarkup(
			<RouterTaskWorkbench
				api={{} as AaasKeysApi}
				root="/router"
				taskPath="/task"
				operations={operations}
				selected={selected}
				details={details}
				errors={new Map()}
				locate={{ id: selected }}
				statusLabels={{ completed: "已完成" }}
				onSelect={() => {}}
				onRetry={() => {}}
				history={{ events: [], next_cursor: null, loading: false, error: "" }}
			/>,
		);
		expect(html).toMatch(/分组输入-1.*分组输入-2.*分组输入-3/s);
		expect(html).toContain("Operation 4 · 已完成");
		expect(html).toContain("选择分组以读取记录");
	}
});

test("a long loaded Operation initially mounts a bounded event timeline", () => {
	const html = renderToStaticMarkup(
		<RouterExecutionWorkbench
			api={{} as AaasKeysApi}
			path="/trajectory"
			operation={operation}
			events={Array.from({ length: 160 }, (_, i) =>
				historyEvent(i + 1, "operation.progress", operation.queued_at, { stage: "running" }),
			)}
			operations={[]}
			historyError=""
			loadingHistory={false}
			group={{ active: true, analysis: null, query: "", select: () => {} }}
		/>,
	);
	expect(html.match(/<li data-kind=/g)).toHaveLength(100);
	expect(html).toContain("显示更多已加载记录");
});

test("the summary renders only the selected Operation snapshot, including measured zero", () => {
	const usage = { complete: true, total_tokens: 2178, input_tokens: 2000, output_tokens: 178 };
	const current = {
		status: "completed",
		usage,
		overview: { folded_steps: 0, confirmed_restores: 0, inherited_handoffs: 0, total_tokens: 2178 },
	};
	const render = (op: typeof current | undefined) =>
		renderToStaticMarkup(<OperationOverviewCard current={op} loadingOperation={!op} />);
	expect(render(undefined)).toContain("加载中");
	expect(render(current).match(/<dd>0<\/dd>/g)).toHaveLength(3);
	expect(render(current)).toContain("2,178");
	expect(render({ ...current, overview: { ...current.overview, inherited_handoffs: 2 } })).toContain(
		"<dt>继承 Handoff 数</dt><dd>2</dd>",
	);
	const unknown = { ...current, overview: { ...current.overview, confirmed_restores: null } };
	expect(renderToStaticMarkup(<OperationOverviewCard current={unknown} loadingOperation={false} />)).toContain(
		"<dt>确认恢复调用</dt><dd>未记录</dd>",
	);
});
