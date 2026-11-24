import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AaasKeysApi, AaasKeysApiError } from "../api/aaas-keys-api.ts";
import { formatBeijingMillis } from "../beijing-time.ts";
import { createStaleResponseGuard } from "../data-state.ts";
import session from "../user-conversations/session-views.module.css";
import { safeJson } from "../user-conversations/session-view-helpers.ts";
import { errorMessage } from "./orchestration-ui.ts";
import { RouterExecutionWorkbench } from "./router-execution-workbench.tsx";
import styles from "./router-execution-workbench.module.css";
import type { RouterHistoryEvent, RouterTrajectoryOperation } from "./router-operation-trajectory.tsx";

type Summary = { id: string; sequence: number; status: string };
type HistoryPage = { events: RouterHistoryEvent[]; next_cursor: string | null };

type TaskHistory = HistoryPage & { loading: boolean; error: string; more?: () => void };
function OperationLedger({
	api,
	root,
	taskPath,
	operation,
	operations,
	id,
	active,
	analysis,
	query,
	select,
	history,
	legacy,
	onLegacy,
}: {
	api: AaasKeysApi;
	root: string;
	taskPath: string;
	operation: RouterTrajectoryOperation;
	operations: Summary[];
	id: string;
	active: boolean;
	analysis: HTMLElement | null;
	query: string;
	select: () => void;
	history: TaskHistory;
	legacy: boolean;
	onLegacy: () => void;
}) {
	const [page, setPage] = useState<HistoryPage>({ events: [], next_cursor: null });
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [guard] = useState(createStaleResponseGuard);
	const load = useCallback(
		(after: string | null) => {
			const ticket = guard.begin();
			setLoading(true);
			setError("");
			const params = new URLSearchParams({ operation_id: id });
			if (after) params.set("after", after);
			void api.request<HistoryPage>(taskPath + "/history?" + params, "GET", undefined, ticket.signal).then(
				(data) =>
					ticket.commit(() => {
						setPage((previous) => ({
							next_cursor: data.next_cursor,
							events: [
								...new Map(
									[...(after ? previous.events : []), ...data.events]
										.filter((e) => (e.operation_id ?? e.user_input_for_operation_id) === id)
										.map((e) => [e.sequence, e]),
								).values(),
							],
						}));
						setLoading(false);
					}),
				(cause) =>
					ticket.commit(() => {
						if (cause instanceof AaasKeysApiError && cause.status === 400) onLegacy();
						else setError(errorMessage(cause));
						setLoading(false);
					}),
			);
		},
		[api, guard, id, taskPath, onLegacy],
	);
	const shared = legacy || (!history.next_cursor && !history.error);
	const events = shared
		? history.events.filter((e) => (e.operation_id ?? e.user_input_for_operation_id) === id)
		: page.events;
	useEffect(() => {
		if (!shared) load(null);
		return () => guard.cancel();
	}, [guard, load, shared]);
	useEffect(() => {
		if (legacy && active && events.length === 0 && !history.loading && !history.error) history.more?.();
	}, [legacy, active, events.length, history.loading, history.error, history.more]);
	return (
		<>
			<RouterExecutionWorkbench
				api={api}
				path={root + "/operations/" + id + "/trajectory"}
				operation={operation}
				events={events}
				operations={operations}
				historyError={shared ? history.error : error}
				loadingHistory={shared ? history.loading : loading}
				onLoadMoreEvents={shared ? history.more : page.next_cursor ? () => load(page.next_cursor) : undefined}
				group={{ active, analysis, query, select }}
			/>
			{error && <button onClick={() => load(page.next_cursor)}>重试历史记录</button>}
		</>
	);
}

export function RouterTaskWorkbench({
	api,
	root,
	taskPath,
	operations,
	selected,
	details,
	errors,
	locate,
	statusLabels,
	onSelect,
	onRetry,
	history,
	loadMoreOperations,
}: {
	api: AaasKeysApi;
	root: string;
	taskPath: string;
	operations: Summary[];
	selected: string;
	details: ReadonlyMap<string, RouterTrajectoryOperation>;
	errors: ReadonlyMap<string, string>;
	locate: { id: string };
	statusLabels: Record<string, string>;
	onSelect: (id: string) => void;
	onRetry: (id: string) => void;
	history: TaskHistory;
	loadMoreOperations?: () => void;
}) {
	const [legacy, setLegacy] = useState(false);
	const onLegacy = useCallback(() => setLegacy(true), []);
	const taskEvents = history.events.filter((e) => e.operation_id === null && !e.user_input_for_operation_id);
	const [query, setQuery] = useState("");
	const [analysis, setAnalysis] = useState<HTMLDivElement | null>(null);
	const scroll = useRef<HTMLDivElement>(null);
	const headers = useRef(new Map<string, HTMLElement>());
	const hasTarget = operations.some((item) => item.id === locate.id);
	useLayoutEffect(() => {
		const pane = scroll.current;
		const group = headers.current.get(locate.id);
		if (!pane || !group) return;
		function align() {
			if (pane && group) pane.scrollTop += group.getBoundingClientRect().top - pane.getBoundingClientRect().top;
		}
		align();
		// Earlier groups may finish loading after navigation. Stop anchoring as soon as the reader interacts.
		const observer = new ResizeObserver(align);
		for (const el of headers.current.values()) {
			observer.observe(el);
			if (el === group) break;
		}
		const stop = () => observer.disconnect();
		const gestures = ["wheel", "touchstart", "pointerdown", "keydown"];
		for (const type of gestures) pane.addEventListener(type, stop);
		return () => {
			stop();
			for (const type of gestures) pane.removeEventListener(type, stop);
		};
	}, [locate, hasTarget]);
	return (
		<section className={session.view} aria-label="执行详情三栏视图">
			<div className={styles.workspace}>
				<aside className={styles.pane + " " + styles.leftPane} aria-label="Task 完整执行记录">
					<header className={styles.paneHeader}>
						<div>
							<h3>Task 完整执行记录</h3>
							<span className={styles.paneHint}>按 Operation 分组展示整个 Task 的执行历史</span>
						</div>
						<input
							aria-label="搜索执行记录"
							type="search"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="搜索已加载记录"
						/>
					</header>
					<div className={styles.paneBody} ref={scroll}>
						{taskEvents.length > 0 && (
							<details>
								<summary>Task 事件</summary>
								{taskEvents
									.filter((e) =>
										(e.type + " " + (e.summary ?? "")).toLowerCase().includes(query.trim().toLowerCase()),
									)
									.map((e) => (
										<details key={e.sequence}>
											<summary>
												{formatBeijingMillis(e.created_at)} · {e.type}
												{e.type === "user.message" && " · 未记录所属 Operation"}
											</summary>
											<pre>{safeJson(e.payload ?? e.summary)}</pre>
										</details>
									))}
							</details>
						)}
						{operations.map((item) => {
							const op = details.get(item.id);
							const active = item.id === selected;
							return (
								<section
									key={item.id}
									ref={(el) => {
										if (el) headers.current.set(item.id, el);
										else headers.current.delete(item.id);
									}}
									className={styles.operationGroup}
								>
									<button
										type="button"
										aria-pressed={active}
										className={styles.groupHeading}
										onClick={() => onSelect(item.id)}
									>
										Operation {item.sequence} · {statusLabels[item.status] ?? item.status}
										{op && (
											<small>
												{formatBeijingMillis(op.queued_at)} —{" "}
												{op.ended_at ? formatBeijingMillis(op.ended_at) : "尚未结束"}
											</small>
										)}
									</button>
									{op ? (
										<OperationLedger
											history={history}
											legacy={legacy}
											onLegacy={onLegacy}
											api={api}
											root={root}
											taskPath={taskPath}
											id={item.id}
											operation={op}
											operations={operations}
											active={active}
											analysis={analysis}
											query={query}
											select={() => onSelect(item.id)}
										/>
									) : errors.has(item.id) ? (
										<button onClick={() => onRetry(item.id)}>{errors.get(item.id)} · 重试</button>
									) : (
										<small>{active ? "正在读取…" : "选择分组以读取记录"}</small>
									)}
								</section>
							);
						})}
						{loadMoreOperations && <button onClick={loadMoreOperations}>加载更多 Operation 分组</button>}
						{history.more && <button onClick={history.more}>加载更多 Task 事件</button>}
					</div>
				</aside>
				<div className={styles.analysisSlot} ref={setAnalysis} />
			</div>
		</section>
	);
}
