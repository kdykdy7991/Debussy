import type { AaasKeysApi } from "../api/aaas-keys-api.ts";
import type { RouterCallUsage } from "./router-context-diagnostics.tsx";
import { RouterExecutionWorkbench } from "./router-execution-workbench.tsx";

export type RouterTrajectoryOperation = {
	sequence: number;
	input: string;
	result: string | null;
	queued_at: string;
	ended_at: string | null;
	status?: string;
	error?: { code: string } | null;
	cancel_reason?: string | null;
};
export type RouterHistoryEvent = {
	sequence: string;
	operation_id: string | null;
	user_input_for_operation_id?: string | null;
	type: string;
	summary: string | null;
	context_committed: boolean | null;
	payload?: unknown;
	redacted?: boolean;
	local_result?: { provider: string; is_error: boolean; output: string | null };
	created_at: string;
};

export type RouterTrajectoryCall = RouterCallUsage & {
	id: string;
	kind: "model" | "mcp" | "bash";
	name: string;
	call_index: number | null;
	started_at: string;
	ended_at: string | null;
	duration_ms: number | null;
	outcome: keyof typeof outcomes;
	error_code: string | null;
	mcp_server_id: string | null;
	mcp_revision: number | null;
	bash?: { command: string | null; output: string | null };
};

type RouterRecord = {
	key: string;
	title: string;
	preview: string;
	role: "用户" | "助手" | "工具" | "系统";
	time: string;
	completedAt: string | null;
	durationMs: number | null;
	status: string;
	abnormal: boolean;
	call?: RouterTrajectoryCall;
	event?: RouterHistoryEvent;
};

const outcomes = {
	request_recorded: "仅记录到请求",
	response_recorded: "已记录响应",
	success: "成功",
	error: "失败",
	cancelled: "已取消",
};

export function buildRouterTrajectory(
	operation: RouterTrajectoryOperation,
	calls: readonly RouterTrajectoryCall[],
	events: readonly RouterHistoryEvent[],
): RouterRecord[] {
	const records: RouterRecord[] = [
		{
			key: "input",
			title: "用户输入",
			preview: operation.input,
			role: "用户",
			time: operation.queued_at,
			completedAt: null,
			durationMs: null,
			status: "",
			abnormal: false,
		},
	];
	for (const call of calls) {
		const model = call.kind === "model";
		records.push({
			key: call.id,
			title: model ? "模型请求" : call.name,
			preview: model
				? `${call.name} · ${outcomes[call.outcome]}`
				: call.bash?.command || call.error_code || outcomes[call.outcome],
			role: model ? "助手" : "工具",
			time: call.started_at,
			completedAt: call.ended_at,
			durationMs: call.duration_ms,
			status: outcomes[call.outcome],
			abnormal: call.outcome === "error",
			call,
		});
	}
	if (operation.result !== null && operation.ended_at !== null) {
		records.push({
			key: "result",
			title: "助手输出",
			preview: operation.result,
			role: "助手",
			time: operation.ended_at,
			completedAt: null,
			durationMs: null,
			status: "",
			abnormal: false,
		});
	}
	for (const event of events) {
		if (
			event.type === "user.message" ||
			(event.type === "assistant.message" && event.context_committed && event.summary === operation.result)
		)
			continue;
		records.push({
			key: `event:${event.sequence}`,
			title: event.type,
			preview: event.summary ?? "",
			role: event.local_result ? "工具" : "系统",
			time: event.created_at,
			completedAt: null,
			durationMs: null,
			status: event.local_result ? (event.local_result.is_error ? "失败" : "成功") : "",
			abnormal: event.type === "operation.failed" || event.local_result?.is_error === true,
			event,
		});
	}
	return records.sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
}

export function RouterOperationTrajectory({
	api,
	path,
	operation,
	events,
	operations = [],
	historyError,
	loadingHistory,
	onLoadMoreEvents,
}: {
	api: AaasKeysApi;
	path: string;
	operation: RouterTrajectoryOperation;
	operationId: string;
	events: readonly RouterHistoryEvent[];
	operations?: readonly { id: string; sequence: number; status: string }[];
	historyError: string;
	loadingHistory: boolean;
	onLoadMoreEvents?: () => void;
}): React.JSX.Element {
	return (
		<RouterExecutionWorkbench
			api={api}
			path={path}
			operation={operation}
			events={events}
			operations={operations}
			historyError={historyError}
			loadingHistory={loadingHistory}
			onLoadMoreEvents={onLoadMoreEvents}
		/>
	);
}
