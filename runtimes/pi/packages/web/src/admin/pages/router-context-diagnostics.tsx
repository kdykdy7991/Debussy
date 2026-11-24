import type { ReactNode } from "react";
import styles from "./router-context-diagnostics.module.css";

type Count = number | null | undefined;
type Size = { messages: number; estimatedTokens: number };
type Coverage = "observed" | "partial" | "missing";

type Stale = {
	step: number;
	callIndex: number | null;
	marker: "missing" | "empty" | "present";
	accepted: readonly number[];
	protected: readonly number[];
	invalid: number;
	outOfWindow: number;
};

type ViewSample = {
	callIndex: number;
	stepCount: number;
	boundary: number;
	foldedCount: number;
	newFoldedCount: number;
	newFoldedSteps: readonly number[];
	protectedSteps: readonly number[];
	protectedStepsOmitted: number;
	stale: readonly Stale[];
	staleOmitted: number;
	before: Size;
	after: Size;
	modelEstimatedTokens: number;
	mappingInvalidated: boolean;
	degradedReason?: string;
};

type Overflow = {
	attempt: number;
	triggerCallIndex: number | null;
	outcome: "incomplete" | "succeeded" | "failed" | "aborted";
	firstSummaryCallIndex?: number;
	lastSummaryCallIndex?: number;
	retryCallIndex?: number;
	retryExhausted?: boolean;
	mappingInvalidatedAt?: number;
	tokensBefore?: number;
	estimatedTokensAfter?: number;
};

type BudgetCheck = {
	estimated: number | null;
	budget: number;
	full: number;
	index: number;
	original: number;
	reason?: "tokens" | "index_limit";
};

type InheritanceChoice = {
	operationSequence: number;
	committedSequence?: string;
	handoffSequence?: string;
	handoffMode?: "replace" | "fallback";
	readBackRange?: RouterHandoff["readBackRange"];
	source?: "handoff" | "raw_history" | "input_only";
	mode: "full" | "index" | "original";
	reason?: string;
	trigger?: string;
	detail?: string;
};

type InheritanceReport = {
	schemaVersion: number;
	operationSequence: number;
	protocolVersion?: string;
	path: "projection" | "legacy";
	restoreAvailable?: boolean;
	budgetRejection?: BudgetCheck["reason"];
	budget?: {
		initialEstimate: number | null;
		finalEstimate: number | null;
		available: number;
		contextWindow?: number;
	};
	inheritance: readonly InheritanceChoice[];
	omittedInheritance: number;
	execution: {
		snapshotVersion: number;
		capabilityRevision: number;
		snapshotHash: string;
		workerFingerprint: string;
	};
};

type Budget = {
	projection: {
		attempts: readonly BudgetCheck[];
		inheritance: readonly InheritanceChoice[];
		omittedInheritance: number;
	};
	firstRequest?: BudgetCheck;
	failedStage?: "projection" | "first_request";
};

type FoldReport = {
	confirmedRestoreCalls?: number;
	schemaVersion: number;
	protocolVersion?: string;
	coverage: Coverage;
	outcomeCode?: string;
	folding?: {
		stepCount: number;
		boundary: number;
		foldedSteps: readonly number[];
		missingProgress: number;
		invalidStale: number;
		outOfWindow: number;
		protectedStale: number;
	};
	requests?: {
		providerStreamInvocations: number;
		confirmedFoldedCount: number;
		viewSamples: readonly ViewSample[];
		omittedViewSamples: number;
		unmatchedCalls: number;
		overflow: readonly Overflow[];
		omittedOverflow: number;
		overflowWithoutStart: number;
	};
	budget?: Budget;
};

type RestoreStatus =
	| "shown"
	| "invalid"
	| "incomplete"
	| "protected"
	| "mapping_invalid"
	| "cap"
	| "oversized"
	| "not_committed"
	| "denied"
	| "unavailable";

type RestoreSample = {
	attempt: number;
	callIndex: number | null;
	toolIndex: number | null;
	requested: { current: number; history: number } | null;
	readAttempts: number;
	preparedUnits: number;
	preparedBytes: number;
	delivery: "unconfirmed" | "confirmed" | "rejected" | "blocked_before_execute";
	returnedBytes?: number;
	deduplicatedUnits: number;
	statuses: Partial<Record<RestoreStatus, number>>;
	sources?: readonly ({ step: number } | { operationId: string; sequence: string })[];
};

type RestoreReport = {
	schemaVersion: number;
	coverage: Coverage;
	requests: number;
	confirmedCalls?: number;
	restoredSteps: number;
	restoredEvents: number;
	returnedBytes: number;
	omittedSamples?: number;
	omittedSources?: number;
	samples?: readonly RestoreSample[];
};

export type RouterHandoff = {
	schemaVersion: number;
	mode: "replace" | "fallback";
	committed: boolean;
	conclusion?: string;
	progress?: readonly { step: number; text: string }[];
	openItems?: readonly string[];
	constraints?: readonly string[];
	flags?: { progressClipped?: boolean };
	limitations: readonly string[];
	evidenceRefs: readonly unknown[];
	readBackRange?: { sequenceStart: string; sequenceEnd: string } | null;
};

export type RouterHandoffNode = {
	sequence: string;
	operation_id: string | null;
	operation_sequence: number;
	operation_state: string;
	created_at: string;
	payload: RouterHandoff;
};

type DiagnosticEvent = { sequence: string } & (
	| { type: "context.fold"; payload: FoldReport }
	| { type: "context.restore"; payload: RestoreReport }
	| { type: "operation.handoff"; payload: RouterHandoff }
);

export type RouterTrajectoryContext = {
	status: "recorded" | "not_enabled" | "not_recorded" | "pending";
	operation_sequence?: number;
	events: readonly DiagnosticEvent[];
	inheritance?: { sequence: string; created_at: string; payload: InheritanceReport };
	handoffs?: readonly RouterHandoffNode[];
};

export type RouterCallUsage = {
	input_tokens?: Count;
	output_tokens?: Count;
	cache_read_tokens?: Count;
	cache_write_tokens?: Count;
};

const formatter = new Intl.NumberFormat("zh-CN");
const count = (value: Count) =>
	typeof value === "number" && Number.isFinite(value) ? formatter.format(value) : "未知";
const stepList = (steps: readonly number[]) => (steps.length ? steps.map((step) => `Step ${step}`).join("、") : "无");
const callName = (index: Count) => (index == null ? "调用未知" : `调用 #${index}`);
const markerLabels = { missing: "无 STALE 行", empty: "STALE 空值", present: "非空 STALE" };
const restoreLabels: Record<RestoreStatus, string> = {
	shown: "已可见／已交付（shown）",
	invalid: "无效",
	incomplete: "未完成",
	protected: "受保护",
	mapping_invalid: "映射失效",
	cap: "超限",
	oversized: "单项过大",
	not_committed: "未提交",
	denied: "拒绝",
	unavailable: "不可用",
};
const deliveryLabels = {
	confirmed: "已确认交付",
	unconfirmed: "未确认交付",
	rejected: "结果未交付",
	blocked_before_execute: "执行前阻止",
};
const overflowLabels = { incomplete: "处理不完整", succeeded: "处理成功", failed: "处理失败", aborted: "已中止" };
const reasons: Readonly<Record<string, string>> = {
	not_completed: "前序 Operation 未完成",
	no_handoff: "无 Handoff",
	invalid_handoff: "Handoff 校验未通过",
	uncommitted_handoff: "Handoff 超出提交水位或前序尚无提交水位",
	fallback_handoff: "前序 Handoff 为 fallback",
	restore_unavailable: "恢复工具不可用",
	required_fields: "索引摘要无法保留必要事项或约束",
	legacy_snapshot: "冻结快照走旧版原始历史路径",
	full_limit: "已达到完整 Handoff 数量上限",
	token_budget: "初始 Context 超出 Token 预算",
	not_internal: "Handoff 可见性不符合内部事件要求",
	unsupported_version: "Handoff 事件版本不受支持",
	payload_limit: "Handoff 超出可读取大小",
	invalid_payload: "Handoff 的结构或内容不符合要求",
	conclusion_mismatch: "Handoff 正文与已提交结果不一致",
	invalid_references: "回读范围或证据引用无效",
	explicit_fields_mismatch: "未完成事项或约束与结论不一致",
	invalid_sources: "已提交来源或证据未通过核验",
	input_anchor_mismatch: "当前输入锚点不一致",
	message_prefix_changed: "消息前缀已变化",
	malformed_tool_order: "工具消息顺序异常",
	hook_error: "Context Hook 异常",
	empty_conclusion: "终稿为空",
	conclusion_over_limit: "终稿超出长度限制",
	final_assistant_unconfirmed: "无法确认最终助手回复",
	final_response_incomplete: "最终回复不完整",
	unfinished_tool_calls: "工具调用未完成",
	tool_history_unconfirmed: "无法确认工具历史",
	sensitive_conclusion: "终稿含敏感内容",
	explicit_fields_incomplete: "未能完整保留显式事项或约束",
	explicit_evidence_unverified: "显式证据无法核实",
	construction_failed: "Handoff 构造失败",
	source_history_unavailable: "来源历史无法回读",
	source_content_limited: "来源内容受限",
	progress_clipped: "PROGRESS 超出保留上限",
	open_items_not_identified: "未识别出未完成事项",
	constraints_not_identified: "未识别出约束",
	evidence_not_identified: "未识别出证据引用",
};
const reasonLabel = (reason: string) => (Object.hasOwn(reasons, reason) ? reasons[reason] : reason);

export function inheritanceReason(choice: InheritanceChoice): string {
	return [choice.trigger, choice.reason, choice.detail]
		.filter((item): item is string => Boolean(item))
		.map(reasonLabel)
		.join(" · ");
}

export function inheritanceMode(choice: InheritanceChoice): string {
	if (choice.mode === "full") return "完整 Handoff（full）";
	if (choice.mode === "index") return "Handoff 索引（index）";
	return choice.source === "input_only" ? "仅输入和执行状态" : "原始历史";
}

function Details({ label, children }: { label: string; children: ReactNode }) {
	return (
		<details className={styles.details}>
			<summary>{label}</summary>
			{children}
		</details>
	);
}

function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
	return (
		<dl className={styles.facts}>
			{items.map(([label, value]) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>{value}</dd>
				</div>
			))}
		</dl>
	);
}

function describeStale(marker: Stale, report?: FoldReport) {
	const window =
		report?.protocolVersion === "refold-pi/v1" || report?.protocolVersion === "refold-pi/v2"
			? marker.step > 0
				? `Step ${Math.max(0, marker.step - 3)}–${marker.step - 1}`
				: "空窗口"
			: "未知";
	const boundary = report?.folding?.boundary;
	const waiting = marker.accepted.filter((step) => boundary !== undefined && step >= boundary);
	const folded = marker.accepted.filter((step) => report?.folding?.foldedSteps.includes(step));
	return (
		<li key={marker.step}>
			<strong>
				Step {marker.step} · 源{callName(marker.callIndex)} · {markerLabels[marker.marker]}
			</strong>
			<span>
				合法窗口 {window} · 接受 {stepList(marker.accepted)} · 因保护或无法回读而拒绝 {stepList(marker.protected)}
			</span>
			{(marker.invalid > 0 || marker.outOfWindow > 0) && (
				<span>
					拒绝 · 窗外 {marker.outOfWindow} / 无效 {marker.invalid}，具体编号未记录
				</span>
			)}
			{waiting.length > 0 && <span>尚未越过最终边界 {stepList(waiting)}</span>}
			{folded.length > 0 && <span>本 Operation 折叠计划已包含 {stepList(folded)}，实际发包见对应请求</span>}
		</li>
	);
}

function restoreResult(statuses: RestoreSample["statuses"]) {
	const items = (Object.keys(restoreLabels) as RestoreStatus[]).flatMap((key) =>
		statuses[key] ? [`${restoreLabels[key]} ${statuses[key]}`] : [],
	);
	return items.length ? items.join(" · ") : "无额外状态";
}

export function RestoreAttempt({ item }: { item: RestoreSample }) {
	return (
		<>
			<strong>
				{callName(item.callIndex)} · 恢复尝试 {item.attempt} · {deliveryLabels[item.delivery]}
			</strong>
			<span>
				当前 Step {count(item.requested?.current)} · 前序历史 {count(item.requested?.history)} · 读取尝试{" "}
				{count(item.readAttempts)} · 工具索引 {count(item.toolIndex)}
			</span>
			<span>
				准备 {count(item.preparedUnits)} 项 / {count(item.preparedBytes)} 字节 · 去重{" "}
				{count(item.deduplicatedUnits)} · 已交付{" "}
				{count(item.delivery === "confirmed" ? item.returnedBytes : undefined)} 字节
			</span>
			<span>{restoreResult(item.statuses)}</span>
			{item.delivery === "confirmed" &&
				item.sources?.map((source) =>
					"step" in source ? (
						<span key={`step:${source.step}`}>来源 · Step {source.step}</span>
					) : (
						<span key={`${source.operationId}:${source.sequence}`}>
							来源 · Operation {source.operationId} / 事件 #{source.sequence}
						</span>
					),
				)}
		</>
	);
}

export function readRouterContext(context?: RouterTrajectoryContext) {
	const events = context?.events?.filter((event) => event.payload?.schemaVersion === 1);
	const fold = events?.find((event) => event.type === "context.fold");
	const restore = events?.find((event) => event.type === "context.restore");
	const handoff = events?.find((event) => event.type === "operation.handoff");
	const samples = fold?.payload.requests?.viewSamples ?? [];
	const markers = new Map<number, Stale>();
	for (const sample of samples) {
		for (const marker of sample.stale) markers.set(marker.step, marker);
	}
	return { fold, restore, handoff, inheritance: context?.inheritance, samples, markers: [...markers.values()] };
}

type Diagnostics = ReturnType<typeof readRouterContext>;

export function RouterCallContext({
	callIndex,
	usage,
	diagnostics,
}: {
	callIndex: number;
	usage?: RouterCallUsage;
	diagnostics: Diagnostics;
}) {
	const report = diagnostics.fold?.payload;
	const sample = diagnostics.samples.find((item) => item.callIndex === callIndex);
	const produced = diagnostics.markers.filter((item) => item.callIndex === callIndex);
	return (
		<div className={styles.callContext}>
			<Facts
				items={[
					["模型 Context 估算", count(sample?.modelEstimatedTokens)],
					["Folding 前估算", count(sample?.before.estimatedTokens)],
					["Folding 后估算", count(sample?.after.estimatedTokens)],
					["Provider 实报非缓存输入", count(usage?.input_tokens)],
					["Provider 实报输出", count(usage?.output_tokens)],
					[
						"Provider 实报缓存读取 / 写入",
						`${count(usage?.cache_read_tokens)} / ${count(usage?.cache_write_tokens)}`,
					],
				]}
			/>
			{sample ? (
				<Facts
					items={[
						["消息数（前 → 后）", `${count(sample.before.messages)} → ${count(sample.after.messages)}`],
						["已观测 Step / boundary", `${count(sample.stepCount)} / ${count(sample.boundary)}`],
						["本次新增折叠 Step", `${count(sample.newFoldedCount)} · ${stepList(sample.newFoldedSteps)}`],
						["本次视图累计折叠", count(sample.foldedCount)],
						[
							"受保护 Step",
							`${stepList(sample.protectedSteps)}${sample.protectedStepsOmitted ? `（另省略 ${sample.protectedStepsOmitted}）` : ""}`,
						],
						[
							"降级 / 映射",
							sample.degradedReason
								? `${reasonLabel(sample.degradedReason)}${sample.mappingInvalidated ? " · 映射失效" : ""}`
								: "未观测到降级",
						],
					]}
				/>
			) : (
				<p className={styles.note}>本次请求的 Context 视图未记录。</p>
			)}
			{produced.length > 0 && (
				<>
					<h5>该调用产生的 STALE 判定</h5>
					<ul className={styles.steps}>{produced.map((marker) => describeStale(marker, report))}</ul>
				</>
			)}
			{sample && sample.stale.length > 0 && (
				<>
					<h5>发包前处理的 STALE 判定</h5>
					<ul className={styles.steps}>{sample.stale.map((marker) => describeStale(marker, report))}</ul>
				</>
			)}
			{(sample?.staleOmitted ?? 0) > 0 && (
				<p className={styles.note}>该视图省略了 {sample?.staleOmitted} 条 STALE 判定。</p>
			)}
			{(sample || produced.length > 0) && (
				<p className={styles.note}>逐 Step 普通文本、仅工具调用和 PROGRESS 分类未记录。</p>
			)}
			{callIndex === 1 && diagnostics.inheritance?.payload.budget && (
				<Facts
					items={[
						["初始 Context 估算", count(diagnostics.inheritance.payload.budget.initialEstimate)],
						["最终投影估算", count(diagnostics.inheritance.payload.budget.finalEstimate)],
						["可用 Context 预算", count(diagnostics.inheritance.payload.budget.available)],
					]}
				/>
			)}
			{callIndex === 1 && report?.budget && (
				<Details label="首轮 Context Budget">
					<BudgetDetails budget={report.budget} outcomeCode={report.outcomeCode} />
				</Details>
			)}
		</div>
	);
}

export function BudgetDetails({ budget, outcomeCode }: { budget: Budget; outcomeCode?: string }) {
	const describe = (item: BudgetCheck) =>
		`估算 ${count(item.estimated)} / 可用 ${count(item.budget)} Token · 完整 ${count(item.full)} / 索引 ${count(item.index)} / 原始 ${count(item.original)}`;
	return (
		<>
			<Facts
				items={[
					["首包复核", budget.firstRequest ? describe(budget.firstRequest) : "未记录"],
					[
						"超限阶段",
						budget.failedStage === "projection"
							? "历史投影"
							: budget.failedStage === "first_request"
								? "首包复核"
								: "无已记录超限",
					],
					["错误码", outcomeCode ?? "—"],
				]}
			/>
			{budget.projection.attempts.length > 0 && (
				<ul className={styles.steps}>
					{budget.projection.attempts.map((item, index) => (
						<li key={`projection-${index + 1}`}>
							<strong>历史投影 {index + 1}</strong>
							<span>
								{describe(item)}
								{item.reason === "index_limit"
									? " · 超出索引数"
									: item.reason === "tokens"
										? " · 超出 Token"
										: ""}
							</span>
						</li>
					))}
				</ul>
			)}
			{budget.projection.inheritance.length > 0 && (
				<ul className={styles.steps}>
					{budget.projection.inheritance.map((item) => (
						<li key={item.operationSequence}>
							<strong>
								前序 Operation {item.operationSequence} · {inheritanceMode(item)}
							</strong>
							{item.handoffSequence && <span>Handoff 事件 #{item.handoffSequence}</span>}
							{(item.reason || item.trigger) && <span>{inheritanceReason(item)}</span>}
						</li>
					))}
				</ul>
			)}
			{budget.projection.omittedInheritance > 0 && <p>省略 {budget.projection.omittedInheritance} 条继承记录。</p>}
		</>
	);
}

export function foldStatus(diagnostics: Diagnostics) {
	const report = diagnostics.fold?.payload;
	if (
		report?.coverage === "partial" ||
		(report?.coverage === "observed" && report.requests?.confirmedFoldedCount == null)
	)
		return "数据不完整";
	if (report?.coverage !== "observed") return "未记录";
	return report.requests?.confirmedFoldedCount === 0 ? "未触发" : "已记录";
}

export function FoldEvidence({
	diagnostics,
	modelCalls,
	ledgerComplete,
	onSelectCall,
}: {
	diagnostics: Diagnostics;
	modelCalls: ReadonlyMap<number, RouterCallUsage>;
	ledgerComplete: boolean;
	onSelectCall: (index: number) => void;
}) {
	const { fold, markers, samples } = diagnostics;
	const report = fold?.payload;
	if (!report) return null;
	const requests = report.requests;
	const folding = report.folding;
	const folded = requests?.confirmedFoldedCount;
	const observed = report.coverage === "observed";
	const foldingEnabled = report.protocolVersion !== "handoff-only/v1";
	const progress = foldingEnabled && folding ? Math.max(0, folding.stepCount - folding.missingProgress) : undefined;
	const markerSummary = foldingEnabled && observed && folding?.stepCount === markers.length;
	const accepted = markers.reduce((sum, item) => sum + item.accepted.length, 0);
	const rejected = folding ? folding.invalidStale + folding.outOfWindow + folding.protectedStale : undefined;
	const overflow = requests?.overflow;
	const overflowState = overflow?.length
		? `已观测 ${count(overflow.length)} 次`
		: observed && overflow
			? "未触发"
			: "未记录";

	const sampleIndexes = new Set([
		...samples.map((item) => item.callIndex),
		...markers.flatMap((item) => (item.callIndex === null ? [] : [item.callIndex])),
	]);
	return (
		<Details label="Step、STALE 与发包详情">
			<Facts
				items={[
					[
						"LLM 调用（账本）",
						ledgerComplete
							? count(modelCalls.size)
							: modelCalls.size > 0
								? `已加载 ${count(modelCalls.size)}`
								: "未知",
					],
					["已到达 Provider 发包边界", count(requests?.providerStreamInvocations)],
					["已观测 Step", count(folding?.stepCount)],
					["有效 PROGRESS（汇总）", foldingEnabled ? count(progress) : "未启用"],
					[
						"STALE 输出 / 接受引用 / 拒绝引用",
						foldingEnabled
							? `${markerSummary ? count(markers.filter((item) => item.marker !== "missing").length) : "未知"} / ${markerSummary ? count(accepted) : "未知"} / ${count(rejected)}`
							: "未启用",
					],
					["实际折叠 Step", foldingEnabled ? count(folded) : "Folding 已关闭"],

					["最终边界", count(folding?.boundary)],
					...(!diagnostics.restore && report.confirmedRestoreCalls != null
						? [["已确认恢复调用", count(report.confirmedRestoreCalls)] as const]
						: []),
					["未关联请求 / 省略视图", count(requests?.unmatchedCalls) + " / " + count(requests?.omittedViewSamples)],
					["Pi overflow 恢复", overflowState],
					["省略 overflow 样本", count(requests?.omittedOverflow)],
				]}
			/>
			{markers.length > 0 && (
				<Details label="逐 Step STALE 判定">
					<ul className={styles.steps}>{markers.map((marker) => describeStale(marker, report))}</ul>
				</Details>
			)}
			{[...sampleIndexes]
				.sort((a, b) => a - b)
				.map((index) =>
					modelCalls.has(index) ? (
						<button key={index} type="button" className={styles.link} onClick={() => onSelectCall(index)}>
							查看调用 #{index} 的折叠判定
						</button>
					) : (
						<Details key={index} label={callName(index) + " · 未关联到账本"}>
							<RouterCallContext callIndex={index} diagnostics={diagnostics} />
						</Details>
					),
				)}
			{overflow && overflow.length > 0 && (
				<Details label="Pi overflow">
					<ul className={styles.steps}>
						{overflow.map((item) => (
							<li key={item.attempt}>
								<strong>
									尝试 {item.attempt} · 触发{callName(item.triggerCallIndex)} · {overflowLabels[item.outcome]}
								</strong>
								<span>
									摘要调用 {callName(item.firstSummaryCallIndex)} 至 {callName(item.lastSummaryCallIndex)} ·
									重试 {callName(item.retryCallIndex)}
									{item.retryExhausted ? " · 重试耗尽" : ""}
								</span>
								<span>
									处理前 Token {count(item.tokensBefore)} · 处理后估算 {count(item.estimatedTokensAfter)}
								</span>
								<span>
									映射失效{" "}
									{item.mappingInvalidatedAt === undefined ? "未记录" : callName(item.mappingInvalidatedAt)}
								</span>
							</li>
						))}
					</ul>
				</Details>
			)}
		</Details>
	);
}
