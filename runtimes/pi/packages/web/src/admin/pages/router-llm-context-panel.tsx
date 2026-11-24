import { useMemo, useState } from "react";
import { formatBeijingMillis } from "../beijing-time.ts";
import { safeJson } from "../user-conversations/session-view-helpers.ts";
import session from "../user-conversations/session-views.module.css";
import { annotateRouterContext, type RouterLlmContextResponse } from "./router-context-model.ts";
import styles from "./router-execution-workbench.module.css";
import type { RouterTrajectoryCall } from "./router-operation-trajectory.tsx";

import { RouterCallContext, type readRouterContext } from "./router-context-diagnostics.tsx";

type Filter = "all" | "fold" | "handoff" | "restore";

const filters: readonly { value: Filter; label: string }[] = [
	{ value: "all", label: "全部" },
	{ value: "fold", label: "Folding Card" },
	{ value: "handoff", label: "Handoff" },
	{ value: "restore", label: "Restore Result" },
];

export function RouterLlmContextPanel({
	diagnostics,
	calls,
	callIndex,
	context,
	loading,
	error,
	estimatedTokens,
	onSelectCall,
	onRetry,
}: {
	diagnostics?: ReturnType<typeof readRouterContext>;
	calls: readonly RouterTrajectoryCall[];
	callIndex: number | null;
	context?: RouterLlmContextResponse;
	loading: boolean;
	error: string;
	estimatedTokens?: number | null;
	onSelectCall: (index: number) => void;
	onRetry: () => void;
}): React.JSX.Element {
	const [filter, setFilter] = useState<Filter>("all");
	const entries = useMemo(() => annotateRouterContext(context?.request), [context]);
	const modelCalls = calls.filter((call) => call.kind === "model" && call.call_index !== null);
	const selectedCall = modelCalls.find((call) => call.call_index === callIndex);
	const completedAt = context?.completed_at ?? selectedCall?.ended_at;
	const visible = entries.filter((entry) => filter === "all" || entry.marker === filter);
	const counts = {
		fold: entries.filter((entry) => entry.marker === "fold").length,
		handoff: entries.filter((entry) => entry.marker === "handoff").length,
		restore: entries.filter((entry) => entry.marker === "restore").length,
	};
	return (
		<aside className={`${styles.pane} ${styles.contextPane}`} aria-label="实际 LLM Context">
			<header className={styles.paneHeader}>
				<div>
					<h3>实际 Context</h3>
					<span className={styles.paneHint}>按真实请求消息顺序</span>
				</div>
				<select
					aria-label="选择 LLM Call"
					value={callIndex ?? ""}
					onChange={(event) => {
						const next = Number(event.currentTarget.value);
						if (Number.isInteger(next) && next > 0) {
							setFilter("all");
							onSelectCall(next);
						}
					}}
				>
					<option value="" disabled>
						选择调用
					</option>
					{modelCalls.map((call) => (
						<option key={call.id} value={call.call_index ?? ""}>
							LLM Call #{call.call_index} · {call.name}
						</option>
					))}
				</select>
			</header>
			<div className={styles.paneBody}>
				<p className={styles.sourceNote} data-source="trace">
					来源：真实 LLM 调用 Trace 的 <code>request_payload</code>，管理员读取时脱敏。此处不是 HTTP
					原始报文，也不混入重建投影。
				</p>
				{error && (
					<p className={session.error} role="alert">
						{error}{" "}
						<button type="button" onClick={onRetry}>
							重试
						</button>
					</p>
				)}
				{loading && <p className={session.hint}>正在读取本次请求的 Context…</p>}
				{modelCalls.length === 0 && !loading && (
					<p className={session.hint}>当前 Operation 没有已记录的 LLM 调用。</p>
				)}
				{callIndex !== null && !loading && !error && context?.request == null && (
					<p className={session.notice}>LLM Call #{callIndex} 只留下调用账本，未保存请求 Context 原文。</p>
				)}
				{callIndex !== null && (
					<details className={styles.controls}>
						<summary>调用详情 · LLM Call #{callIndex}</summary>
						<dl className={styles.facts}>
							<div>
								<dt>模型</dt>
								<dd>{context?.model ?? selectedCall?.name ?? "未记录"}</dd>
							</div>
							<div>
								<dt>开始</dt>
								<dd>{formatBeijingMillis(context?.started_at ?? selectedCall?.started_at ?? "")}</dd>
							</div>
							<div>
								<dt>结束</dt>
								<dd>{completedAt ? formatBeijingMillis(completedAt) : "未记录"}</dd>
							</div>
							<div>
								<dt>调用耗时</dt>
								<dd>{selectedCall?.duration_ms == null ? "未记录" : selectedCall.duration_ms + " ms"}</dd>
							</div>
							{context && (
								<div>
									<dt>脱敏</dt>
									<dd>{context.redacted ? "已替换敏感值" : "未发现敏感值"}</dd>
								</div>
							)}
						</dl>
						{diagnostics && (
							<RouterCallContext callIndex={callIndex} usage={selectedCall} diagnostics={diagnostics} />
						)}
					</details>
				)}
				{context && context.request != null && (
					<>
						<fieldset className={styles.filters} aria-label="Context 消息筛选">
							{filters.map((item) => (
								<button
									key={item.value}
									type="button"
									aria-pressed={filter === item.value}
									onClick={() => setFilter(item.value)}
								>
									{item.label} {item.value === "all" ? entries.length : counts[item.value]}
								</button>
							))}
						</fieldset>
						<p className={session.hint}>
							显示 {visible.length} / {entries.length}{" "}
							项。特殊消息按请求原文识别；未记录的内容不会补写为请求消息。
						</p>
						<div className={styles.contextList}>
							{visible.map((entry) => (
								<details
									key={entry.key}
									className={session.contextEntry}
									data-category={entry.category}
									data-marker={entry.marker ?? undefined}
									data-source="trace"
								>
									<summary>
										<span className={session.entryPosition}>
											{entry.category === "tools"
												? "Schema"
												: entry.position === null
													? "配置"
													: `#${entry.position}`}
										</span>
										<span className={session.entryMain}>
											<strong>
												{entry.marker ? `${markerLabel(entry.marker)} · ${entry.label}` : entry.label}
											</strong>

											<span className={styles.entryPreview}>{entry.text.slice(0, 140) || "（空内容）"}</span>
										</span>
										<span className={session.entrySize}>{entry.text.length.toLocaleString()} 字符</span>
									</summary>
									<div className={session.contentBlock}>
										<p>{entry.sourceDetail}</p>
										<pre>{safeJson(entry.value)}</pre>
									</div>
								</details>
							))}
							{visible.length === 0 && <p className={session.hint}>本次请求没有匹配的特殊消息。</p>}
						</div>
						<footer className={styles.contextTotal}>
							<strong>Context 合计</strong>
							<span>
								{entries.filter((entry) => entry.position !== null).length} 条消息 ·{" "}
								{entries.filter((entry) => entry.category === "tools").length} 个工具定义
							</span>
							{estimatedTokens != null && <b>≈ {estimatedTokens.toLocaleString()} tokens</b>}
						</footer>
					</>
				)}
			</div>
		</aside>
	);
}

function markerLabel(marker: "fold" | "handoff" | "restore"): string {
	if (marker === "fold") return "Folding Card";
	if (marker === "handoff") return "Handoff";
	return "Restore Result";
}
