import { formatBeijingMillis } from "../beijing-time.ts";
import { asRecord, readString, safeJson } from "../user-conversations/session-view-helpers.ts";
import type { TrajectoryRow } from "../user-conversations/trajectory-ledger.tsx";
import type {
	RouterHistoryEvent,
	RouterTrajectoryCall,
	RouterTrajectoryOperation,
} from "./router-operation-trajectory.tsx";

export type RouterExecutionKind =
	| "user_input"
	| "preparation"
	| "lifecycle"
	| "outcome"
	| "llm_call"
	| "assistant"
	| "tool_call"
	| "tool_result"
	| "fold"
	| "restore"
	| "handoff"
	| "final"
	| "other";

export type RouterExecutionRecord = TrajectoryRow & {
	readonly key: string;
	readonly kind: RouterExecutionKind;
	readonly order: number;
	readonly time: string;
	readonly fullText: string;
	readonly call?: RouterTrajectoryCall;
	readonly events?: readonly RouterHistoryEvent[];
	readonly step?: number;
	readonly source: "operation" | "trace" | "history";
};

const outcomes: Record<string, string> = {
	request_recorded: "仅记录到请求",
	response_recorded: "已记录响应",
	success: "成功",
	error: "失败",
	cancelled: "已取消",
};

const preparationLabels = new Map([
	["operation.accepted", "请求已受理"],
	["operation.queued", "已入队"],
	["operation.started", "开始执行"],
]);

const terminalTitles = new Map([
	["completed", "执行完成"],
	["failed", "执行失败"],
	["canceled", "执行取消"],
	["cancelled", "执行取消"],
]);

function short(value: string, length = 180): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length <= length ? flat : `${flat.slice(0, length)}…`;
}

function compareSequence(left: RouterHistoryEvent, right: RouterHistoryEvent): number {
	const leftSequence = /^\d+$/.test(left.sequence) ? BigInt(left.sequence) : null;
	const rightSequence = /^\d+$/.test(right.sequence) ? BigInt(right.sequence) : null;
	if (leftSequence === null) return rightSequence === null ? left.sequence.localeCompare(right.sequence) : Infinity;
	if (rightSequence === null) return -Infinity;
	return Number(leftSequence - rightSequence);
}

function timeOf(value: string): number {
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function payloadText(event: RouterHistoryEvent): string {
	const payload = event.payload;
	if (typeof payload === "string") return payload;
	if (payload === undefined) return event.summary ?? "";
	return safeJson(payload);
}

function preparationDuration(
	accepted: RouterHistoryEvent,
	queued: RouterHistoryEvent,
	started: RouterHistoryEvent,
): number | null {
	if (
		accepted.operation_id === null ||
		accepted.operation_id !== queued.operation_id ||
		accepted.operation_id !== started.operation_id ||
		compareSequence(queued, accepted) !== 1 ||
		compareSequence(started, queued) !== 1
	)
		return null;
	const acceptedAt = Date.parse(accepted.created_at);
	const queuedAt = Date.parse(queued.created_at);
	const startedAt = Date.parse(started.created_at);
	return acceptedAt <= queuedAt && queuedAt <= startedAt ? startedAt - acceptedAt : null;
}

function toolText(event: RouterHistoryEvent): string {
	const payload = asRecord(event.payload);
	if (event.type === "tool.call") {
		const input = payload.input === undefined ? "（未记录参数）" : safeJson(payload.input);
		return `工具：${readString(payload, "tool_name") || event.summary || "未知"}\n调用 ID：${readString(payload, "toolCallId") || "未知"}\n参数：${input}`;
	}
	const parts = Array.isArray(payload.content)
		? payload.content.map((part) => {
				const block = asRecord(part);
				return typeof block.text === "string" ? block.text : safeJson(part);
			})
		: [];
	return [
		`工具：${readString(payload, "tool_name") || event.summary || "未知"}`,
		`调用 ID：${readString(payload, "toolCallId") || "未知"}`,
		`结果：${parts.join("\n") || "（未记录结果正文）"}`,
		payload.isError === true ? "状态：失败" : "状态：成功",
	].join("\n");
}

function foldPreview(event: RouterHistoryEvent): string {
	const payload = asRecord(event.payload);
	const folding = asRecord(payload.folding);
	const requests = asRecord(payload.requests);
	const parts = [
		payload.protocolVersion ? String(payload.protocolVersion) : "协议未知",
		folding.stepCount !== undefined ? `已观测 ${String(folding.stepCount)} Step` : "Step 未记录",
		requests.confirmedFoldedCount !== undefined ? `确认折叠 ${String(requests.confirmedFoldedCount)}` : "折叠数未知",
		folding.boundary !== undefined ? `边界 ${String(folding.boundary)}` : "边界未记录",
	];
	return parts.join(" · ");
}

function restorePreview(event: RouterHistoryEvent): string {
	const payload = asRecord(event.payload);
	return [
		payload.requests !== undefined ? `请求 ${String(payload.requests)}` : "请求数未知",
		payload.restoredSteps !== undefined ? `恢复 Step ${String(payload.restoredSteps)}` : "Step 数未知",
		payload.restoredEvents !== undefined ? `恢复事件 ${String(payload.restoredEvents)}` : "事件数未知",
		payload.returnedBytes !== undefined ? `返回 ${String(payload.returnedBytes)} 字节` : "字节数未知",
	].join(" · ");
}

function handoffPreview(event: RouterHistoryEvent): string {
	const payload = asRecord(event.payload);
	return [
		payload.mode === "replace" ? "replace" : payload.mode === "fallback" ? "fallback" : "模式未知",
		payload.committed === true ? "已提交" : "未提交",
		Array.isArray(payload.limitations) && payload.limitations.length > 0
			? `限制 ${payload.limitations.length} 项`
			: "无已记录限制",
	].join(" · ");
}

function callText(call: RouterTrajectoryCall): string {
	const token = (name: string, value: number | null | undefined) =>
		value === null || value === undefined ? null : `${name}：${value.toLocaleString()} tokens`;
	return [
		`LLM Call #${call.call_index ?? "未知"}`,
		`模型：${call.name}`,
		`状态：${outcomes[call.outcome] ?? call.outcome}`,
		`开始：${formatBeijingMillis(call.started_at)}`,
		`结束：${call.ended_at ? formatBeijingMillis(call.ended_at) : "未记录"}`,
		`耗时：${call.duration_ms === null ? "未知" : `${call.duration_ms} ms`}`,
		...(call.error_code ? [`错误码：${call.error_code}`] : []),
		...(call.mcp_server_id ? [`MCP Server：${call.mcp_server_id}`] : []),
		token("非缓存输入", call.input_tokens),
		token("输出", call.output_tokens),
		token("缓存读取", call.cache_read_tokens),
		token("缓存写入", call.cache_write_tokens),
	]
		.filter((line): line is string => line !== null)
		.join("\n");
}

/** Steps are derived from tool groups and validated against the persisted ReFold report. */
function assignSteps(
	events: readonly RouterHistoryEvent[],
	calls: readonly RouterTrajectoryCall[],
): { stepByCall: Map<string, number>; stepByTool: Map<string, number>; stepCount: number } {
	const stepByCall = new Map<string, number>();
	const stepByTool = new Map<string, number>();
	const modelCalls = calls
		.filter((call) => call.kind === "model" && call.call_index !== null)
		.sort((left, right) => timeOf(left.started_at) - timeOf(right.started_at));
	let nextStep = 0;
	let unownedStep: number | null = null;
	let unownedAt = 0;
	for (const event of [...events].sort(compareSequence)) {
		if (event.type !== "tool.call") continue;
		const at = timeOf(event.created_at);
		const owner = [...modelCalls].reverse().find((call) => timeOf(call.ended_at ?? call.started_at) <= at + 1000);
		let step: number;
		if (owner && owner.call_index !== null) {
			const key = `call:${owner.call_index}`;
			step = stepByCall.get(key) ?? nextStep++;
			stepByCall.set(key, step);
		} else {
			if (unownedStep === null || at - unownedAt > 1000) unownedStep = nextStep++;
			unownedAt = at;
			step = unownedStep;
		}
		const id = readString(asRecord(event.payload), "toolCallId");
		if (id) stepByTool.set(id, step);
	}
	return { stepByCall, stepByTool, stepCount: nextStep };
}

export function buildRouterExecutionRecords(
	operation: RouterTrajectoryOperation,
	calls: readonly RouterTrajectoryCall[],
	events: readonly RouterHistoryEvent[],
	context?: { events?: readonly { type: string; payload?: unknown }[] },
): { records: RouterExecutionRecord[]; stepsReliable: boolean; stepCount: number } {
	const { stepByCall, stepByTool, stepCount } = assignSteps(events, calls);
	const foldEvent = context?.events?.find((event) => event.type === "context.fold");
	const reportedSteps = asRecord(asRecord(foldEvent?.payload).folding).stepCount;
	const stepsReliable = typeof reportedSteps !== "number" || reportedSteps === stepCount;
	const stepOf = (event: RouterHistoryEvent): number | undefined => {
		const id = readString(asRecord(event.payload), "toolCallId");
		return id ? stepByTool.get(id) : undefined;
	};
	const stepLabel = (step: number | undefined) =>
		stepsReliable && step !== undefined ? `Step ${step} · ` : "工具组 · ";
	const inputEvents: RouterHistoryEvent[] = [];
	const resultEvents: RouterHistoryEvent[] = [];
	const hasFinalAnswer = operation.result !== null && operation.ended_at !== null;
	const operationConclusion = terminalTitles.get(operation.status ?? "");
	const terminalEvents = events.filter(
		(event) => event.type.startsWith("operation.") && terminalTitles.has(event.type.slice("operation.".length)),
	);
	const completion = terminalEvents[0];
	const completionPayload = asRecord(completion?.payload);
	const completionForAnswer =
		hasFinalAnswer &&
		terminalEvents.length === 1 &&
		completion?.type === "operation.completed" &&
		(!operation.status || operation.status === "completed") &&
		(completionPayload.result === operation.result ||
			(completionPayload.result === undefined &&
				Date.parse(completion.created_at) === Date.parse(operation.ended_at!)))
			? completion
			: undefined;
	const records: RouterExecutionRecord[] = [
		{
			key: "input",
			kind: "user_input",
			order: 0,
			title: operation.sequence > 1 ? "用户追加输入" : "用户输入",
			preview: short(operation.input),
			role: "用户",
			time:
				events.find(
					(event) =>
						event.type === "user.message" &&
						(event.user_input_for_operation_id || event.summary === operation.input),
				)?.created_at ?? operation.queued_at,
			completedAt: null,
			durationMs: null,
			status: "",
			abnormal: false,
			fullText: operation.input,
			events: inputEvents,
			source: "operation",
		},
	];
	let order = 1;
	for (const call of calls) {
		if (call.kind !== "model") continue;
		records.push({
			key: call.id,
			kind: "llm_call",
			order: order++,
			title: `LLM Call #${call.call_index ?? "未知"}`,
			preview: short(`${call.name} · ${outcomes[call.outcome] ?? call.outcome}`),
			role: "助手",
			time: call.started_at,
			completedAt: call.ended_at,
			durationMs: call.duration_ms,
			status: outcomes[call.outcome] ?? call.outcome,
			abnormal: call.outcome === "error",
			fullText: callText(call),
			call,
			step: call.call_index === null ? undefined : stepByCall.get(`call:${call.call_index}`),
			source: "trace",
		});
	}
	for (const event of [...events].sort(compareSequence)) {
		const base = {
			key: `event:${event.sequence}`,
			order: Number.MAX_SAFE_INTEGER - 1,
			time: event.created_at,
			completedAt: null,
			durationMs: null,
			events: [event],
			source: "history" as const,
		};
		const terminalState = event.type.startsWith("operation.") ? event.type.slice("operation.".length) : "";
		const terminalTitle = terminalTitles.get(terminalState);
		if (terminalTitle) {
			if (event === completionForAnswer) {
				resultEvents.push(event);
				continue;
			}
			const payload = asRecord(event.payload);
			const error = asRecord(payload.error);
			const operationReason = terminalState === "failed" ? operation.error?.code : operation.cancel_reason;
			const reason = [
				...new Set(
					[
						readString(error, "code"),
						readString(error, "message"),
						readString(payload, "error"),
						readString(payload, "reason"),
						event.summary,
						operationReason,
					].filter(Boolean),
				),
			].join(" · ");
			records.push({
				...base,
				key: terminalEvents.length === 1 && terminalTitle === operationConclusion ? "outcome" : base.key,
				kind: "outcome",
				title: terminalTitle,
				preview: terminalState === "completed" ? short(readString(payload, "result")) : reason,
				role: "系统",
				status: "",
				abnormal: terminalState === "failed",
				fullText: "",
			});
			continue;
		}
		if (event.type === "user.message") {
			if ((event.user_input_for_operation_id || event.summary === operation.input) && inputEvents.length === 0) {
				inputEvents.push(event);
				continue;
			}
			records.push({
				...base,
				kind: "user_input",
				title: "用户输入事件",
				preview: short(event.summary ?? ""),
				role: "用户",
				status: "",
				abnormal: false,
				fullText: payloadText(event),
			});
			continue;
		}
		if (event.type === "assistant.message") {
			if (hasFinalAnswer && event.context_committed && event.summary === operation.result) {
				resultEvents.push(event);
				continue;
			}
			records.push({
				...base,
				kind: "assistant",
				title: "Assistant 消息",
				preview: short(event.summary ?? ""),
				role: "助手",
				status: "",
				abnormal: false,
				fullText: payloadText(event),
			});
			continue;
		}
		if (event.type === "tool.call") {
			records.push({
				...base,
				kind: "tool_call",
				title: `${stepLabel(stepOf(event))}Tool Call`,
				preview: short(readString(asRecord(event.payload), "tool_name") || event.summary || "工具调用"),
				role: "工具",
				status: "调用已记录",
				abnormal: false,
				fullText: toolText(event),
				step: stepOf(event),
			});
			continue;
		}
		if (event.type === "tool.result") {
			const isError = asRecord(event.payload).isError === true;
			records.push({
				...base,
				kind: "tool_result",
				title: `${stepLabel(stepOf(event))}Tool Result`,
				preview: short(event.local_result?.output ?? payloadText(event)),
				role: "工具",
				status: isError ? "失败" : "成功",
				abnormal: isError,
				fullText: toolText(event),
				step: stepOf(event),
			});
			continue;
		}
		if (event.type === "context.fold") {
			records.push({
				...base,
				kind: "fold",
				title: "ReFold 折叠",
				preview: foldPreview(event),
				role: "系统",
				status: "诊断记录",
				abnormal: false,
				fullText: payloadText(event),
			});
			continue;
		}
		if (event.type === "context.restore") {
			records.push({
				...base,
				kind: "restore",
				title: "Restore 历史恢复",
				preview: restorePreview(event),
				role: "系统",
				status: "诊断记录",
				abnormal: false,
				fullText: payloadText(event),
			});
			continue;
		}
		if (event.type === "operation.handoff") {
			records.push({
				...base,
				kind: "handoff",
				title: `Handoff · ${handoffPreview(event)}`,
				preview: short(
					asRecord(event.payload).conclusion ? String(asRecord(event.payload).conclusion) : (event.summary ?? ""),
				),
				role: "系统",
				status: "交接记录",
				abnormal: false,
				fullText: payloadText(event),
			});
			continue;
		}
		const preparationLabel = preparationLabels.get(event.type);
		records.push({
			...base,
			kind: preparationLabel ? "lifecycle" : "other",
			title: preparationLabel ?? (event.type === "context.inheritance" ? "历史继承决策" : event.type),
			preview: short(event.summary ?? ""),
			role: "系统",
			status: "",
			abnormal: false,
			fullText: payloadText(event),
		});
	}
	if (operation.result !== null && operation.ended_at !== null) {
		records.push({
			key: "result",
			kind: "final",
			order: Number.MAX_SAFE_INTEGER,
			title: "最终回答",
			preview: short(operation.result),
			role: "助手",
			time: operation.ended_at,
			completedAt: null,
			durationMs: null,
			status: completionForAnswer || operation.status === "completed" ? "已完成" : "",
			abnormal: false,
			fullText: operation.result,
			events: resultEvents,
			source: "operation",
		});
	}
	if (
		terminalEvents.length === 0 &&
		operation.ended_at &&
		operationConclusion &&
		!(hasFinalAnswer && operation.status === "completed")
	) {
		records.push({
			key: "outcome",
			kind: "outcome",
			order: Number.MAX_SAFE_INTEGER,
			title: operationConclusion,
			preview: operation.error?.code ?? operation.cancel_reason ?? "",
			role: "系统",
			time: operation.ended_at,
			completedAt: null,
			durationMs: null,
			status: "",
			abnormal: operation.status === "failed",
			fullText: [operationConclusion, operation.error?.code ?? operation.cancel_reason].filter(Boolean).join("\n"),
			source: "operation",
		});
	}
	records.sort(
		(left, right) =>
			timeOf(left.time) - timeOf(right.time) ||
			left.order - right.order ||
			(left.events?.[0] && right.events?.[0]
				? compareSequence(left.events[0], right.events[0])
				: left.key.localeCompare(right.key)),
	);
	const preparationCounts = new Map<string, number>();
	for (const event of events) {
		if (event.operation_id !== null && preparationLabels.has(event.type)) {
			preparationCounts.set(event.operation_id, (preparationCounts.get(event.operation_id) ?? 0) + 1);
		}
	}
	for (let index = 0; index + 2 < records.length; index++) {
		// Check both the displayed timeline and the original sequence, which can include filtered-out Task events.
		const record = records[index]!;
		const accepted = record.events?.[0];
		const queued = records[index + 1]?.events?.[0];
		const started = records[index + 2]?.events?.[0];
		if (
			accepted?.type !== "operation.accepted" ||
			queued?.type !== "operation.queued" ||
			started?.type !== "operation.started"
		)
			continue;
		if (accepted.operation_id === null || preparationCounts.get(accepted.operation_id) !== 3) continue;
		const durationMs = preparationDuration(accepted, queued, started);
		if (durationMs === null) continue;
		records.splice(index, 3, {
			...record,
			kind: "preparation",
			title: "执行准备",
			preview: [...preparationLabels.values()].join(" → "),
			completedAt: started.created_at,
			durationMs,
			events: [accepted, queued, started],
		});
	}
	return { records, stepsReliable, stepCount };
}
