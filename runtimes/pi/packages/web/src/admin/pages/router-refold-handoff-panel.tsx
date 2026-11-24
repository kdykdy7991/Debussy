import { useEffect } from "react";
import { formatBeijingMillis } from "../beijing-time.ts";
import { safeJson } from "../user-conversations/session-view-helpers.ts";
import diagnostic from "./router-context-diagnostics.module.css";
import {
	inheritanceMode,
	inheritanceReason,
	type RouterCallUsage,
	BudgetDetails,
	FoldEvidence,
	RestoreAttempt,
	foldStatus,
	type RouterHandoffNode,
	type RouterTrajectoryContext,
	type readRouterContext,
} from "./router-context-diagnostics.tsx";
import { contextFoldCards, contextRestoreResults, type RouterLlmContextResponse } from "./router-context-model.ts";
import type { RouterExecutionRecord } from "./router-execution-records.tsx";
import styles from "./router-execution-workbench.module.css";

export type WorkbenchFocus = { type: "fold" | "handoff" | "restore"; key: string } | null;

const reasonLabels: Readonly<Record<string, string>> = {
	not_completed: "前序 Operation 未完成",
	no_handoff: "无 Handoff",
	invalid_handoff: "Handoff 校验未通过",
	fallback_handoff: "前序 Handoff 为 fallback",
	restore_unavailable: "恢复工具不可用",
	required_fields: "需要保留原始历史",
	empty_conclusion: "终稿为空",
	conclusion_over_limit: "终稿超出长度限制",
	final_assistant_unconfirmed: "无法确认最终助手回复",
	final_response_incomplete: "最终回复不完整",
	unfinished_tool_calls: "工具调用未完成",
	tool_history_unconfirmed: "无法确认工具历史",
	sensitive_conclusion: "终稿含敏感内容",
	explicit_fields_incomplete: "显式事项或约束不完整",
	explicit_evidence_unverified: "显式证据无法核实",
	construction_failed: "Handoff 构造失败",
	source_history_unavailable: "来源历史无法回读",
	source_content_limited: "来源内容受限",
	progress_clipped: "PROGRESS 超出保留上限",
	open_items_not_identified: "未识别出未完成事项",
	constraints_not_identified: "未识别出约束",
	evidence_not_identified: "未识别出证据引用",
};

const reasonLabel = (value: string) => reasonLabels[value] ?? value;
const formatCount = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : "未记录";
const stepRange = (steps: readonly number[]) =>
	steps.length === 0
		? "无 Step"
		: steps.length === 1
			? `Step ${steps[0]}`
			: `Step ${steps[0]}–${steps[steps.length - 1]}`;

export function RouterRefoldHandoffPanel({
	context,
	diagnostics,
	operations,
	records,
	contextByCall,
	modelCalls,
	ledgerComplete,
	loading,
	focus,
	onSelectCall,
	onSelectRecord,
}: {
	context?: RouterTrajectoryContext;
	diagnostics: ReturnType<typeof readRouterContext>;
	operations: readonly { id: string; sequence: number; status: string }[];
	records: readonly RouterExecutionRecord[];
	contextByCall: ReadonlyMap<number, RouterLlmContextResponse>;
	modelCalls: ReadonlyMap<number, RouterCallUsage>;
	ledgerComplete: boolean;
	loading: boolean;
	focus: WorkbenchFocus;
	onSelectCall: (index: number) => void;
	onSelectRecord: (key: string) => void;
}): React.JSX.Element {
	const report = diagnostics.fold?.payload;
	const requests = report?.requests;
	const foldingEnabled = report?.protocolVersion !== "handoff-only/v1";
	const groups = (requests?.viewSamples ?? [])
		.filter((sample) => sample.newFoldedCount > 0)
		.map((sample) => ({
			...sample,
			key: sample.newFoldedSteps.join("-"),
			sourceRecords: records.filter(
				(record) =>
					record.step !== undefined &&
					sample.newFoldedSteps.includes(record.step) &&
					(record.kind === "tool_call" || record.kind === "tool_result"),
			),
		}));
	const restoreSamples = diagnostics.restore?.payload.samples ?? [];
	const decision = context?.inheritance?.payload.schemaVersion === 1 ? context.inheritance : undefined;
	const projection = decision?.payload ?? report?.budget?.projection;
	const projectionRejected = decision?.payload.budgetRejection ?? report?.budget?.projection.attempts.at(-1)?.reason;
	const inheritance = projection?.inheritance ?? [];
	const handoffs = context?.handoffs ?? [];
	const byOperation = new Map<number, RouterHandoffNode>();
	for (const node of handoffs) byOperation.set(node.operation_sequence, node);
	const inherited = new Map(inheritance.map((item) => [item.operationSequence, item]));
	const handoffOperations = [
		...new Set([...operations.map((item) => item.sequence), ...byOperation.keys(), ...inherited.keys()]),
	].sort((left, right) => left - right);

	useEffect(() => {
		if (!focus) return;
		const element = document.getElementById(focusElementId(focus));
		element?.scrollIntoView({ block: "nearest" });
	}, [focus]);

	return (
		<aside className={`${styles.pane} ${styles.middlePane}`} aria-label="ReFold 与 Handoff">
			<header className={styles.paneHeader}>
				<div>
					<h3>上下文管理</h3>
					<span className={styles.paneHint}>ReFold / Restore / Handoff</span>
				</div>
			</header>
			<div className={styles.paneBody}>
				<section className={diagnostic.panel} aria-label="ReFold 折叠区">
					<header>
						<h3>ReFold 折叠区</h3>
						<span className={styles.badge} data-status={foldStatus(diagnostics)}>
							{report
								? foldingEnabled
									? foldStatus(diagnostics)
									: "已关闭"
								: statusLabel(context?.status, loading)}
						</span>
					</header>
					{!foldingEnabled && report && (
						<p className={diagnostic.note}>
							当前 Operation 冻结的协议为 {report.protocolVersion ?? "未知"}，Folding 已关闭。Handoff
							与历史回读仍按实际记录展示。
						</p>
					)}
					{!report && <p className={diagnostic.note}>{noFoldReason(context, loading)}</p>}
					{report && foldingEnabled && groups.length === 0 && (
						<p className={diagnostic.note}>{noFoldReason(context, loading, report)}</p>
					)}
					{groups.map((group) => (
						<details
							key={`${group.callIndex}:${group.key}`}
							id={`router-fold-${group.callIndex}-${group.key}`}
							className={diagnostic.details}
							open={focus?.type === "fold" && focus.key === `${group.callIndex}:${group.key}`}
						>
							<summary>
								折叠组 {stepRange(group.newFoldedSteps)} · 调用 #{group.callIndex}
								<span className={styles.badge} data-status="folded">
									已折叠
								</span>
								<small className={styles.foldMetric}>
									Context 估算　{formatCount(group.before.estimatedTokens)} →{" "}
									{formatCount(group.after.estimatedTokens)} tokens
								</small>
							</summary>
							<dl className={diagnostic.facts}>
								<div>
									<dt>发生位置</dt>
									<dd>
										调用 #{group.callIndex} 发包前 · 边界 {formatCount(group.boundary)}
									</dd>
								</div>
								<div>
									<dt>消息数变化</dt>
									<dd>
										{formatCount(group.before.messages)} → {formatCount(group.after.messages)}
									</dd>
								</div>
								<div>
									<dt>Context 估算变化</dt>
									<dd>
										{formatCount(group.before.estimatedTokens)} → {formatCount(group.after.estimatedTokens)}{" "}
										tokens
										{typeof group.before.estimatedTokens === "number" &&
										typeof group.after.estimatedTokens === "number"
											? `（${group.after.estimatedTokens - group.before.estimatedTokens > 0 ? "+" : ""}${(group.after.estimatedTokens - group.before.estimatedTokens).toLocaleString()}）`
											: ""}
									</dd>
								</div>
								<div>
									<dt>折叠后状态</dt>
									<dd>{group.mappingInvalidated ? "映射失效，报告降级" : "已按请求视图发出"}</dd>
								</div>
							</dl>
							<h4>折叠前原文 · 真实工具事件</h4>
							{group.sourceRecords.length === 0 ? (
								<p className={diagnostic.note}>Step 编号与已保留事件无法逐项对应，不推断原文。</p>
							) : (
								<ul className={diagnostic.steps}>
									{group.sourceRecords.map((record) => (
										<li key={record.key}>
											<details className={styles.inlineDetails}>
												<summary>
													{record.title} · {formatBeijingMillis(record.time)}
												</summary>
												<pre>{record.fullText}</pre>
											</details>
										</li>
									))}
								</ul>
							)}
							<h4>折叠后的真实卡片 · 请求 Trace</h4>
							<FoldCard group={group} context={contextByCall.get(group.callIndex)} onSelectCall={onSelectCall} />
							<button type="button" className={diagnostic.link} onClick={() => onSelectCall(group.callIndex)}>
								在右侧查看这次请求的完整 Context
							</button>
						</details>
					))}
					<FoldEvidence
						diagnostics={diagnostics}
						modelCalls={modelCalls}
						ledgerComplete={ledgerComplete}
						onSelectCall={onSelectCall}
					/>
					{diagnostics.restore && (
						<details className={diagnostic.details} open={focus?.type === "restore"}>
							<summary>Restore 记录 · 原始来源与恢复结果</summary>
							<dl className={diagnostic.facts}>
								<div>
									<dt>事件序号</dt>
									<dd>#{diagnostics.restore.sequence}</dd>
								</div>
								<div>
									<dt>请求 / 确认交付</dt>
									<dd>
										{formatCount(diagnostics.restore.payload.requests)} /{" "}
										{formatCount(diagnostics.restore.payload.confirmedCalls)}
									</dd>
								</div>
								<div>
									<dt>恢复 Step / 事件</dt>
									<dd>
										{formatCount(diagnostics.restore.payload.restoredSteps)} /{" "}
										{formatCount(diagnostics.restore.payload.restoredEvents)}
									</dd>
								</div>
								<div>
									<dt>返回字节</dt>
									<dd>{formatCount(diagnostics.restore.payload.returnedBytes)}</dd>
								</div>
								<div>
									<dt>省略样本 / 来源</dt>
									<dd>
										{formatCount(diagnostics.restore.payload.omittedSamples)} /{" "}
										{formatCount(diagnostics.restore.payload.omittedSources)}
									</dd>
								</div>
								<div>
									<dt>恢复记录覆盖</dt>
									<dd>{diagnostics.restore.payload.coverage ?? "未记录"}</dd>
								</div>
							</dl>
							<ul className={diagnostic.steps}>
								{restoreSamples.map((sample) => (
									<li
										key={sample.attempt}
										id={`router-restore-${sample.attempt}`}
										data-focused={focus?.type === "restore" && focus.key === String(sample.attempt)}
									>
										<RestoreAttempt item={sample} />
										{sample.callIndex !== null && (
											<button
												type="button"
												className={diagnostic.link}
												onClick={() => onSelectCall(sample.callIndex!)}
											>
												查看恢复结果 Context
											</button>
										)}
										<RestoreResult
											context={sample.callIndex === null ? undefined : contextByCall.get(sample.callIndex)}
										/>
									</li>
								))}
							</ul>
						</details>
					)}
				</section>

				<section className={diagnostic.panel} aria-label="Handoff 节点与内容">
					<header>
						<h3>Handoff 节点与内容</h3>
						<span className={styles.badge}>{handoffs.length} 个已记录节点</span>
					</header>
					<h4>{context?.operation_sequence ? `Operation ${context.operation_sequence} · ` : ""}历史继承</h4>
					{!projection && <p className={diagnostic.note}>继承决策未记录</p>}
					{projection && inheritance.length === 0 && projection.omittedInheritance === 0 && (
						<p className={diagnostic.note}>无前序 Operation</p>
					)}
					{projectionRejected && (
						<p className={diagnostic.note}>
							初始 Context 被{projectionRejected === "index_limit" ? "索引数量上限" : "Token 预算"}
							拒绝，下方显示最后评估的投影。
						</p>
					)}
					{report?.budget?.failedStage === "first_request" && (
						<p className={diagnostic.note}>初始 Context 已构建，首个模型请求未通过校验。</p>
					)}
					{projection && projection.omittedInheritance > 0 && (
						<p className={diagnostic.note}>另有 {projection.omittedInheritance} 条继承决策已省略。</p>
					)}
					{decision && (
						<details className={styles.inlineDetails}>
							<summary>决策时间与执行来源</summary>
							<dl className={diagnostic.facts}>
								<div>
									<dt>记录时间</dt>
									<dd>
										{formatBeijingMillis(decision.created_at)} · 事件 #{decision.sequence}
									</dd>
								</div>
								<div>
									<dt>冻结配置</dt>
									<dd>
										{decision.payload.protocolVersion ?? "旧版快照"} · 快照 v
										{decision.payload.execution.snapshotVersion} · 修订{" "}
										{decision.payload.execution.capabilityRevision}
									</dd>
								</div>
								<div>
									<dt>配置指纹</dt>
									<dd>{decision.payload.execution.snapshotHash}</dd>
								</div>
								<div>
									<dt>Worker 实例指纹</dt>
									<dd>{decision.payload.execution.workerFingerprint}</dd>
								</div>
								{decision.payload.restoreAvailable !== undefined && (
									<div>
										<dt>初始回读工具</dt>
										<dd>{decision.payload.restoreAvailable ? "可用" : "不可用"}</dd>
									</div>
								)}
								{!modelCalls.has(1) && decision.payload.budget && (
									<div>
										<dt>初始 Context Token 预算</dt>
										<dd>
											首轮估算 {formatCount(decision.payload.budget.initialEstimate)} · 最终估算{" "}
											{formatCount(decision.payload.budget.finalEstimate)} · 可用{" "}
											{formatCount(decision.payload.budget.available)}
										</dd>
									</div>
								)}
							</dl>
						</details>
					)}
					{report?.budget && !modelCalls.has(1) && (
						<details className={styles.inlineDetails}>
							<summary>首轮投影预算 · 未关联到账本</summary>
							<BudgetDetails budget={report.budget} outcomeCode={report.outcomeCode} />
						</details>
					)}
					{diagnostics.handoff && !handoffs.some((node) => node.sequence === diagnostics.handoff?.sequence) && (
						<details className={styles.inlineDetails}>
							<summary>
								Handoff #{diagnostics.handoff.sequence} · {diagnostics.handoff.payload.mode}
							</summary>
							<p>
								{diagnostics.handoff.payload.committed ? "已提交" : "未提交"} · 有效证据{" "}
								{formatCount(diagnostics.handoff.payload.evidenceRefs.length)}
							</p>
							<pre>{safeJson(diagnostics.handoff.payload)}</pre>
						</details>
					)}
					<ul className={styles.nodeChain}>
						{handoffOperations.map((sequence) => {
							const node = byOperation.get(sequence);
							const inheritedNode = inherited.get(sequence);
							const isCurrent = sequence === context?.operation_sequence;
							const isPrior = context?.operation_sequence !== undefined && sequence < context.operation_sequence;
							const handoffSequence = inheritedNode?.handoffSequence ?? node?.sequence;
							const handoffMode = inheritedNode?.handoffMode ?? node?.payload.mode;
							const range = inheritedNode?.readBackRange ?? node?.payload.readBackRange;
							return (
								<li
									key={sequence}
									id={`router-handoff-${sequence}`}
									data-focused={focus?.type === "handoff" && focus.key === String(sequence)}
								>
									<details open={focus?.type === "handoff" && focus.key === String(sequence)}>
										<summary>
											Operation {sequence}
											{handoffSequence ? ` · Handoff #${handoffSequence}` : ""}
											{handoffMode ? ` · ${handoffMode}` : ""}
											{isCurrent ? (
												<span className={styles.badge} data-status="current">
													当前
												</span>
											) : null}
											{inheritedNode && !projectionRejected ? (
												<span
													className={styles.badge}
													data-status={inheritedNode.mode === "original" ? "unknown" : "inherited"}
												>
													{inheritanceMode(inheritedNode)}
													{inheritedNode.source === "raw_history" && "（raw_history）"}
												</span>
											) : null}
											{node?.payload.conclusion && (
												<small className={styles.nodePreview}>{node.payload.conclusion}</small>
											)}
										</summary>
										<dl className={diagnostic.facts}>
											<div>
												<dt>生成与提交</dt>
												<dd>
													{node
														? `${formatBeijingMillis(node.created_at)} · ${node.operation_state} · ${node.payload.committed ? "已提交" : "未提交"}`
														: "未生成或未记录"}
												</dd>
											</div>
											{(inheritedNode || isPrior) && (
												<div>
													<dt>{projectionRejected ? "最后评估" : "实际采用"}</dt>
													<dd>{inheritedNode ? inheritanceMode(inheritedNode) : "未记录"}</dd>
												</div>
											)}
											{inheritedNode &&
												(inheritedNode.mode === "original" ||
													inheritedNode.trigger ||
													inheritedNode.reason ||
													inheritedNode.detail) && (
													<div>
														<dt>原因</dt>
														<dd>{inheritanceReason(inheritedNode) || "未记录"}</dd>
													</div>
												)}
											{inheritedNode?.committedSequence && (
												<div>
													<dt>当时提交水位</dt>
													<dd>#{inheritedNode.committedSequence}</dd>
												</div>
											)}
											<div>
												<dt>有效证据数</dt>
												<dd>{formatCount(node?.payload.evidenceRefs.length)}</dd>
											</div>
											<div>
												<dt>来源范围</dt>
												<dd>{range ? `${range.sequenceStart}–${range.sequenceEnd}` : "未记录"}</dd>
											</div>
											<div>
												<dt>{node?.payload.mode === "fallback" ? "fallback 原因" : "限制与降级"}</dt>
												<dd>
													{node?.payload.limitations.length
														? node.payload.limitations.map(reasonLabel).join(" · ")
														: node
															? node.payload.mode === "fallback"
																? "payload 未记录具体限制，无法判定原因"
																: "无已记录限制"
															: "—"}
												</dd>
											</div>
										</dl>
										{node?.payload.conclusion && (
											<section className={styles.handoffSection}>
												<h4>Handoff 正文</h4>
												<pre>{node.payload.conclusion}</pre>
											</section>
										)}
										{node && (
											<>
												<details className={styles.inlineDetails}>
													<summary>进度、未完成事项与约束</summary>
													<pre>
														{safeJson({
															progress: node.payload.progress ?? [],
															openItems: node.payload.openItems ?? [],
															constraints: node.payload.constraints ?? [],
															flags: node.payload.flags ?? {},
														})}
													</pre>
												</details>
												<details className={styles.inlineDetails}>
													<summary>证据引用与完整事件</summary>
													<pre>
														{safeJson({
															evidenceRefs: node.payload.evidenceRefs,
															limitations: node.payload.limitations,
														})}
													</pre>
												</details>
												<button
													type="button"
													className={diagnostic.link}
													onClick={() => onSelectRecord(`event:${node.sequence}`)}
												>
													在完整记录中查看事件 #{node.sequence}
												</button>
											</>
										)}
									</details>
								</li>
							);
						})}
					</ul>
				</section>
			</div>
		</aside>
	);
}

function focusElementId(focus: Exclude<WorkbenchFocus, null>): string {
	if (focus.type === "fold") return `router-fold-${focus.key.replace(":", "-")}`;
	if (focus.type === "handoff") return `router-handoff-${focus.key}`;
	return `router-restore-${focus.key}`;
}

function statusLabel(status: string | undefined, loading: boolean): string {
	if (loading) return "读取中";
	if (status === "recorded") return "已记录";
	if (status === "pending") return "执行中";
	if (status === "not_enabled") return "未启用";
	if (status === "not_recorded") return "未记录";
	return "未知";
}

type FoldReportShape = {
	coverage?: string;
	protocolVersion?: string;
	folding?: { stepCount: number; boundary: number; missingProgress: number };
	requests?: { confirmedFoldedCount?: number };
};

function noFoldReason(
	context: RouterTrajectoryContext | undefined,
	loading: boolean,
	report?: FoldReportShape,
): string {
	if (loading) return "正在读取折叠诊断…";
	if (context?.status === "pending") return "Operation 执行中，折叠诊断尚未保存。";
	if (!report) {
		if (context?.status === "not_enabled") return "该 Operation 冻结的协议未启用上下文管理，未生成折叠诊断。";
		return "没有可用的 ReFold 诊断事件，不能推断是否折叠。";
	}
	if (report.coverage === "missing") return "诊断事件已保存，执行报告缺失。";
	const folding = report.folding;
	const confirmed = report.requests?.confirmedFoldedCount;
	if (!folding) return "折叠报告未记录 Step 信息。";
	if (folding.stepCount === 0) return "本次执行未产生工具 Step，因此没有可折叠的组。";
	if (confirmed === 0) {
		if (report.protocolVersion === "handoff-only/v1") return "当前协议已关闭 Folding。";
		if (folding.boundary === 0) return "稳定边界仍为 0，最早 Step 尚未越过边界。";
		if (folding.missingProgress > 0)
			return `已观测 ${folding.stepCount} Step，其中 ${folding.missingProgress} 条缺少有效 PROGRESS，没有形成可确认的折叠引用。`;
		return `已观测 ${folding.stepCount} Step、边界 ${folding.boundary}，但没有 Step 满足折叠条件。`;
	}
	return "本轮没有新增折叠组。";
}

function FoldCard({
	group,
	context,
	onSelectCall,
}: {
	group: { callIndex: number; newFoldedSteps: readonly number[] };
	context?: RouterLlmContextResponse;
	onSelectCall: (index: number) => void;
}): React.JSX.Element {
	if (!context) {
		return (
			<>
				<p className={diagnostic.note}>尚未读取调用 #{group.callIndex} 的请求原文。</p>
				<button type="button" className={diagnostic.link} onClick={() => onSelectCall(group.callIndex)}>
					读取真实折叠卡片
				</button>
			</>
		);
	}
	const cards = contextFoldCards(context.request);
	const first = group.newFoldedSteps[0];
	const last = group.newFoldedSteps[group.newFoldedSteps.length - 1];
	const card = cards.find((entry) =>
		first === undefined || last === undefined
			? true
			: new RegExp(`folded steps\\s+${first}(?:-|–)${last}\\b`).test(entry.text),
	);
	if (!card) {
		return <p className={diagnostic.note}>调用 #{group.callIndex} 的请求中没有找到与此 Step 范围对应的卡片。</p>;
	}
	return (
		<div className={styles.cardBlock}>
			<span className={styles.badge} data-source="trace">
				真实请求消息
			</span>
			<pre>{card.text}</pre>
		</div>
	);
}

function RestoreResult({ context }: { context?: RouterLlmContextResponse }): React.JSX.Element {
	if (!context) return <span className={diagnostic.note}>选择对应调用后可查看恢复结果原文。</span>;
	const results = contextRestoreResults(context.request);
	if (results.length === 0) return <span className={diagnostic.note}>该请求中没有识别到恢复结果消息。</span>;
	return (
		<ul className={diagnostic.steps}>
			{results.map((entry) => (
				<li key={entry.key}>
					<pre>{entry.text}</pre>
				</li>
			))}
		</ul>
	);
}
