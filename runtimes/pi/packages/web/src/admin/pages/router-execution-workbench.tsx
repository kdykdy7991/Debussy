import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AaasKeysApi, AaasKeysApiError } from "../api/aaas-keys-api.ts";
import { formatBeijingMillis } from "../beijing-time.ts";
import { createStaleResponseGuard } from "../data-state.ts";
import { safeJson } from "../user-conversations/session-view-helpers.ts";
import session from "../user-conversations/session-views.module.css";
import { TrajectoryOverview } from "../user-conversations/trajectory-ledger.tsx";
import { errorMessage } from "./orchestration-ui.ts";
import diagnostic from "./router-context-diagnostics.module.css";
import {
	type RouterCallUsage,
	type RouterHandoffNode,
	type RouterTrajectoryContext,
	readRouterContext,
} from "./router-context-diagnostics.tsx";
import type { RouterLlmContextResponse } from "./router-context-model.ts";
import { buildRouterExecutionRecords, type RouterExecutionRecord } from "./router-execution-records.tsx";
import styles from "./router-execution-workbench.module.css";
import { RouterLlmContextPanel } from "./router-llm-context-panel.tsx";
import type {
	RouterHistoryEvent,
	RouterTrajectoryCall,
	RouterTrajectoryOperation,
} from "./router-operation-trajectory.tsx";
import { RouterRefoldHandoffPanel, type WorkbenchFocus } from "./router-refold-handoff-panel.tsx";

type CallPage = {
	entries: readonly RouterTrajectoryCall[];
	next_cursor: string | null;
	context?: RouterTrajectoryContext;
	handoffs?: readonly RouterHandoffNode[];
};

const sourceLabels: Record<RouterExecutionRecord["source"], string> = {
	operation: "Operation 详情",
	trace: "LLM 调用账本",
	history: "Task History 事件",
};

export function RouterExecutionWorkbench({
	api,
	path,
	operation,
	events,
	operations,
	historyError,
	loadingHistory,
	onLoadMoreEvents,
	group,
}: {
	api: AaasKeysApi;
	path: string;
	operation: RouterTrajectoryOperation;
	events: readonly RouterHistoryEvent[];
	operations: readonly { id: string; sequence: number; status: string }[];
	historyError: string;
	loadingHistory: boolean;
	onLoadMoreEvents?: () => void;
	group?: {
		active: boolean;
		analysis: HTMLElement | null;
		select: () => void;
		query: string;
	};
}): React.JSX.Element {
	const [guard] = useState(createStaleResponseGuard);
	const [calls, setCalls] = useState<readonly RouterTrajectoryCall[]>([]);
	const [context, setContext] = useState<RouterTrajectoryContext>();
	const [handoffs, setHandoffs] = useState<readonly RouterHandoffNode[]>([]);
	const [cursor, setCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [selected, setSelected] = useState<string | null>("input");
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [query, setQuery] = useState("");
	const [recordLimit, setRecordLimit] = useState(100);
	const [toolsOpen, setToolsOpen] = useState(false);
	const [actualDuration, setActualDuration] = useState(true);
	const [foldedTools, setFoldedTools] = useState(false);
	const [selectedCallIndex, setSelectedCallIndex] = useState<number | null>(null);
	const [contextByCall, setContextByCall] = useState<ReadonlyMap<number, RouterLlmContextResponse>>(new Map());
	const [contextLoading, setContextLoading] = useState(false);
	const [contextError, setContextError] = useState("");
	const [contextRevision, setContextRevision] = useState(0);
	const [focus, setFocus] = useState<WorkbenchFocus>(null);
	const contextRoot = useMemo(() => path.replace(/\/trajectory$/, ""), [path]);
	const contextPath = useCallback((index: number) => `${contextRoot}/llm-calls/${index}/context`, [contextRoot]);

	const load = useCallback(
		(after: string | null, preservePages = false) => {
			const ticket = guard.begin();
			setLoading(true);
			setError("");
			if (after === null && !preservePages) {
				setContext(undefined);
				setHandoffs([]);
				setCalls([]);
				setCursor(null);
			}
			void api
				.request<CallPage>(
					path + (after ? `?after=${encodeURIComponent(after)}` : ""),
					"GET",
					undefined,
					ticket.signal,
				)
				.then(
					(page) =>
						ticket.commit(() => {
							if (after === null) {
								setContext(page.context);
								setHandoffs(page.handoffs ?? []);
							}
							setCalls((previous) =>
								after || preservePages
									? [...new Map([...previous, ...page.entries].map((call) => [call.id, call])).values()]
									: page.entries,
							);
							setCursor((previous) => (preservePages ? (previous ?? page.next_cursor) : page.next_cursor));
							setLoading(false);
						}),
					(cause: unknown) =>
						ticket.commit(() => {
							if (
								cause instanceof AaasKeysApiError &&
								(cause.status === 401 || cause.status === 403 || cause.status === 404)
							) {
								setContext(undefined);
								setHandoffs([]);
								setCalls([]);
								setCursor(null);
							}
							setError(errorMessage(cause));
							setLoading(false);
						}),
				);
		},
		[api, guard, path],
	);

	const previousStatus = useRef<string | undefined>(undefined);
	useEffect(() => {
		const wasActive = previousStatus.current === "queued" || previousStatus.current === "running";
		previousStatus.current = operation.status;
		load(null, wasActive);
		return () => guard.cancel();
	}, [guard, load, operation.status]);

	const diagnostics = useMemo(() => readRouterContext(context), [context]);
	const execution = useMemo(
		() => buildRouterExecutionRecords(operation, calls, events, context),
		[operation, calls, events, context],
	);
	const modelCalls = useMemo(() => {
		const byIndex = new Map<number, RouterTrajectoryCall>();
		for (const call of calls) {
			if (call.kind === "model" && call.call_index !== null) byIndex.set(call.call_index, call);
		}
		return byIndex;
	}, [calls]);
	const callUsage = useMemo<ReadonlyMap<number, RouterCallUsage>>(
		() => new Map([...modelCalls].map(([index, call]) => [index, call as RouterCallUsage])),
		[modelCalls],
	);
	const input = execution.records.find((record) => record.key === "input")!;
	const result =
		execution.records.find((record) => record.key === "result") ??
		execution.records.find((record) => record.kind === "outcome");
	const needle = (group?.query ?? query).trim().toLowerCase();
	const visible = execution.records.filter((record) =>
		needle
			? [record.title, record.preview, record.status, ...(record.events?.map((event) => event.type) ?? [])]
					.join(" ")
					.toLowerCase()
					.includes(needle)
			: !(foldedTools && (record.kind === "tool_call" || record.kind === "tool_result")),
	);
	const displayed = group ? visible.slice(0, recordLimit) : visible;
	const estimatedTokens = diagnostics.samples.find(
		(sample) => sample.callIndex === selectedCallIndex,
	)?.modelEstimatedTokens;
	const handoffContext = useMemo<RouterTrajectoryContext | undefined>(
		() => (context ? { ...context, handoffs } : undefined),
		[context, handoffs],
	);

	useEffect(() => {
		if (selectedCallIndex === null && modelCalls.size > 0) setSelectedCallIndex([...modelCalls.keys()][0] ?? null);
	}, [modelCalls, selectedCallIndex]);

	useEffect(() => {
		void contextRevision;
		if (group && !group.active) return;
		if (selectedCallIndex === null) {
			setContextByCall(new Map());
			return;
		}
		const abort = new AbortController();
		setContextLoading(true);
		setContextError("");
		void api
			.request<RouterLlmContextResponse>(contextPath(selectedCallIndex), "GET", undefined, abort.signal)
			.then(
				(data) => {
					if (abort.signal.aborted) return;
					setContextByCall((previous) => new Map(previous).set(data.call_index, data));
				},
				(cause: unknown) => {
					if (!abort.signal.aborted) setContextError(errorMessage(cause));
				},
			)
			.finally(() => {
				if (!abort.signal.aborted) setContextLoading(false);
			});
		return () => abort.abort();
	}, [api, contextPath, contextRevision, selectedCallIndex, group?.active]);

	const selectCall = useCallback(
		(index: number) => {
			group?.select();
			setSelectedCallIndex(index);
			const call = modelCalls.get(index);
			if (call) {
				setSelected(call.id);
				setExpanded((previous) => new Set(previous).add(call.id));
			}
			setFocus(null);
		},
		[modelCalls, group?.select],
	);

	function selectRecord(record: RouterExecutionRecord) {
		group?.select();
		setSelected(record.key);
		setExpanded((previous) => new Set(previous).add(record.key));
		if (record.call?.kind === "model" && record.call.call_index !== null) {
			setSelectedCallIndex(record.call.call_index);
			setFocus(null);
			return;
		}
		if (record.kind === "fold") {
			const sample = diagnostics.samples.find((item) => item.newFoldedCount > 0);
			if (sample) {
				setSelectedCallIndex(sample.callIndex);
				setFocus({ type: "fold", key: `${sample.callIndex}:${sample.newFoldedSteps.join("-")}` });
			}
			return;
		}
		if (record.kind === "restore") {
			const sample = diagnostics.restore?.payload.samples?.[0];
			setFocus({ type: "restore", key: String(sample?.attempt ?? "1") });
			if (sample?.callIndex !== null && sample?.callIndex !== undefined) setSelectedCallIndex(sample.callIndex);
			return;
		}
		if (record.kind === "handoff") {
			const sequence = record.events?.[0]?.sequence;
			const node = handoffs.find((item) => item.sequence === sequence);
			setFocus({ type: "handoff", key: String(node?.operation_sequence ?? sequence ?? "") });
		}
	}

	function toggleExpanded(key: string) {
		setExpanded((previous) => {
			const next = new Set(previous);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}

	const ledger = (
		<>
			<details className={styles.controls} onToggle={(event) => setToolsOpen(event.currentTarget.open)}>
				<summary>记录工具与耗时概览</summary>
				<header className={session.trajectoryOverview}>
					<strong>完整执行记录</strong>
					<span>
						第 {operation.sequence} 次 Operation · {modelCalls.size} 次 LLM Call · {execution.stepCount} 个工具
						Step
						{execution.stepsReliable ? "" : "（Step 编号未与折叠报告一致，显示为工具组）"}
					</span>
				</header>
				<div className={session.ledgerToolbar} role="toolbar" aria-label="执行记录工具栏">
					<button type="button" aria-pressed={selected === "input"} onClick={() => selectRecord(input)}>
						查看输入
					</button>
					{result ? (
						<button type="button" aria-pressed={selected === result.key} onClick={() => selectRecord(result)}>
							查看结果
						</button>
					) : (
						<span className={session.hint}>尚无结果</span>
					)}
					<button type="button" aria-pressed={actualDuration} onClick={() => setActualDuration(!actualDuration)}>
						{actualDuration ? "真实耗时" : "等宽概览"}
					</button>
					<button
						type="button"
						disabled={execution.records.every(
							(record) => record.kind !== "tool_call" && record.kind !== "tool_result",
						)}
						aria-pressed={foldedTools}
						onClick={() => setFoldedTools(!foldedTools)}
					>
						{foldedTools ? "展开工具记录" : "折叠工具记录"}
					</button>
					{!group && (
						<input
							type="search"
							aria-label="搜索执行记录"
							value={query}
							onChange={(event) => setQuery(event.currentTarget.value)}
							placeholder="搜索记录、工具、折叠与交接"
						/>
					)}
				</div>
				{(!group || toolsOpen) && (
					<TrajectoryOverview
						records={execution.records}
						actualDuration={actualDuration}
						selected={selected}
						formatTime={formatBeijingMillis}
						onSelect={selectRecord}
					/>
				)}
			</details>
			{loading && calls.length === 0 && <output className={session.hint}>正在读取调用记录…</output>}
			{error && (
				<p className={session.error} role="alert">
					{error}{" "}
					<button type="button" onClick={() => load(cursor)}>
						重试
					</button>
				</p>
			)}
			{historyError && (
				<p className={session.error} role="alert">
					{historyError}
				</p>
			)}
			<ol className={styles.timeline}>
				{displayed.map((record) => (
					<li key={record.key} data-kind={record.kind} data-error={record.abnormal}>
						<ExecutionRecordRow
							record={record}
							selected={(group?.active ?? true) && selected === record.key}
							expanded={expanded.has(record.key)}
							onSelect={() => selectRecord(record)}
							onToggle={() =>
								group && (!group.active || selected !== record.key)
									? selectRecord(record)
									: toggleExpanded(record.key)
							}
						/>
						{expanded.has(record.key) && (
							<div className={styles.recordDetail}>
								<header>
									<span>{sourceLabels[record.source]}</span>
									<time dateTime={record.time}>{formatBeijingMillis(record.time)}</time>
								</header>
								{(record.source !== "history" ||
									record.kind === "tool_call" ||
									record.kind === "tool_result") && (
									<pre>{record.fullText || "（该记录未留存可展示正文）"}</pre>
								)}
								{record.events?.map((event) => (
									<div key={event.sequence} className={styles.originalEvent}>
										<header>
											<time dateTime={event.created_at}>{formatBeijingMillis(event.created_at)}</time>
											<code>{event.type}</code>
										</header>
										<pre>
											{event.redacted ? "[内容已脱敏]\n" : ""}
											{event.payload === undefined
												? (event.summary ?? "（未留存 payload）")
												: safeJson(event.payload)}
										</pre>
									</div>
								))}
								{record.call?.kind === "model" && record.call.call_index !== null && (
									<button
										type="button"
										className={diagnostic.link}
										onClick={() => selectCall(record.call!.call_index!)}
									>
										在右侧查看本次 Context
									</button>
								)}
							</div>
						)}
					</li>
				))}
			</ol>
			{needle && visible.length === 0 && <p className={session.hint}>没有匹配记录</p>}
			<div className={session.ledgerFooter}>
				<span>
					{execution.records.length} 条已加载记录{cursor || onLoadMoreEvents ? " · 尚有更多" : ""}
				</span>
				{displayed.length < visible.length && (
					<button onClick={() => setRecordLimit((limit) => limit + 100)}>
						显示更多已加载记录（{displayed.length} / {visible.length}）
					</button>
				)}
				{onLoadMoreEvents && (
					<button type="button" disabled={loadingHistory} onClick={onLoadMoreEvents}>
						{loadingHistory ? "加载中…" : "加载更多事件"}
					</button>
				)}
				{cursor && !error && (
					<button type="button" disabled={loading} onClick={() => load(cursor)}>
						加载更多调用
					</button>
				)}
			</div>
		</>
	);
	const panels = (
		<>
			<RouterRefoldHandoffPanel
				context={handoffContext}
				diagnostics={diagnostics}
				operations={operations}
				records={execution.records}
				contextByCall={contextByCall}
				modelCalls={callUsage}
				ledgerComplete={!loading && !error && cursor === null}
				loading={loading && calls.length === 0}
				focus={focus}
				onSelectCall={selectCall}
				onSelectRecord={(key) => {
					const record = execution.records.find((item) => item.key === key);
					if (record) selectRecord(record);
				}}
			/>
			<RouterLlmContextPanel
				diagnostics={diagnostics}
				calls={calls}
				callIndex={selectedCallIndex}
				context={selectedCallIndex === null ? undefined : contextByCall.get(selectedCallIndex)}
				loading={contextLoading}
				error={contextError}
				estimatedTokens={estimatedTokens}
				onSelectCall={selectCall}
				onRetry={() => setContextRevision((value) => value + 1)}
			/>
		</>
	);
	if (group)
		return (
			<>
				{ledger}
				{group.active && group.analysis && createPortal(panels, group.analysis)}
			</>
		);
	return (
		<section className={session.view} aria-label="执行详情三栏视图">
			<div className={styles.workspace}>
				<aside className={`${styles.pane} ${styles.leftPane}`} aria-label="完整执行记录">
					<header className={styles.paneHeader}>
						<div>
							<h3>完整记录</h3>
							<span className={styles.paneHint}>按时间排序 · 展开查看留存原文</span>
						</div>
						<span className={styles.badge}>
							{visible.length} / {execution.records.length}
						</span>
					</header>
					<div className={styles.paneBody}>{ledger}</div>
				</aside>

				{panels}
			</div>
		</section>
	);
}

function ExecutionRecordRow({
	record,
	selected,
	expanded,
	onSelect,
	onToggle,
}: {
	record: RouterExecutionRecord;
	selected: boolean;
	expanded: boolean;
	onSelect: () => void;
	onToggle: () => void;
}): React.JSX.Element {
	return (
		<>
			<time className={styles.stamp} dateTime={record.time}>
				{formatBeijingMillis(record.time)}
			</time>
			<button
				type="button"
				className={styles.eventCard}
				aria-expanded={expanded}
				aria-pressed={selected}
				onClick={expanded ? onToggle : onSelect}
			>
				<span className={styles.eventIcon} aria-hidden="true">
					{
						{
							user_input: "✎",
							preparation: "⚙",
							lifecycle: "◷",
							outcome: "◎",
							llm_call: "✦",
							assistant: "✦",
							tool_call: "⌘",
							tool_result: "✓",
							fold: "▤",
							restore: "↶",
							handoff: "⇢",
							final: "✓",
							other: "·",
						}[record.kind]
					}
				</span>
				<span>
					<strong>
						{record.title}
						{record.kind === "preparation" && ` · ${record.durationMs} ms`}
					</strong>
					<small>{record.preview}</small>
					<em>
						{[
							record.role,
							record.status,
							record.durationMs !== null && record.kind !== "preparation"
								? `${(record.durationMs / 1000).toFixed(2)} s`
								: "",
						]
							.filter(Boolean)
							.join(" · ")}
					</em>
				</span>
				<span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
			</button>
		</>
	);
}
