import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import {
	RouterCallContext,
	type RouterTrajectoryContext,
	readRouterContext,
} from "../../src/admin/pages/router-context-diagnostics.tsx";
import { RouterRefoldHandoffPanel } from "../../src/admin/pages/router-refold-handoff-panel.tsx";

const context = {
	status: "recorded",
	events: [
		{
			type: "operation.handoff",
			sequence: "37",
			payload: {
				schemaVersion: 1,
				mode: "fallback",
				committed: true,
				limitations: ["explicit_evidence_unverified"],
				evidenceRefs: [],
				readBackRange: null,
			},
		},
		{
			type: "context.fold",
			sequence: "40",
			payload: {
				schemaVersion: 1,
				protocolVersion: "refold-pi/v1",
				coverage: "observed",
				outcomeCode: "CONTEXT_BUDGET_EXCEEDED",
				folding: {
					stepCount: 6,
					boundary: 3,
					foldedSteps: [0],
					missingProgress: 3,
					invalidStale: 1,
					outOfWindow: 2,
					protectedStale: 1,
				},
				requests: {
					providerStreamInvocations: 12,
					confirmedFoldedCount: 1,
					omittedViewSamples: 0,
					unmatchedCalls: 0,
					overflow: [
						{ attempt: 1, triggerCallIndex: 6, outcome: "succeeded", retryCallIndex: 8, mappingInvalidatedAt: 8 },
					],
					omittedOverflow: 0,
					overflowWithoutStart: 0,
					viewSamples: [
						{
							callIndex: 7,
							stepCount: 6,
							boundary: 3,
							foldedCount: 1,
							newFoldedCount: 1,
							newFoldedSteps: [0],
							protectedSteps: [1],
							protectedStepsOmitted: 0,
							stale: [
								{
									step: 4,
									callIndex: 5,
									marker: "empty",
									accepted: [],
									protected: [],
									invalid: 0,
									outOfWindow: 0,
								},
								{
									step: 5,
									callIndex: 6,
									marker: "present",
									accepted: [4],
									protected: [3],
									invalid: 1,
									outOfWindow: 2,
								},
							],
							staleOmitted: 0,
							before: { messages: 13, estimatedTokens: 3182 },
							after: { messages: 12, estimatedTokens: 2630 },
							modelEstimatedTokens: 2700,
							mappingInvalidated: false,
						},
					],
				},
				budget: {
					projection: {
						attempts: [{ estimated: 3100, budget: 3000, full: 1, index: 2, original: 1, reason: "tokens" }],
						inheritance: [
							{ operationSequence: 1, handoffSequence: "7", mode: "original", reason: "fallback_handoff" },
						],
						omittedInheritance: 0,
					},
					failedStage: "projection",
				},
			},
		},
		{
			type: "context.restore",
			sequence: "41",
			payload: {
				schemaVersion: 1,
				coverage: "observed",
				requests: 2,
				confirmedCalls: 1,
				restoredSteps: 1,
				restoredEvents: 0,
				returnedBytes: 372,
				samples: [
					{
						attempt: 1,
						callIndex: 11,
						toolIndex: 0,
						requested: { current: 1, history: 0 },
						readAttempts: 1,
						preparedUnits: 1,
						preparedBytes: 372,
						delivery: "confirmed",
						returnedBytes: 372,
						deduplicatedUnits: 0,
						statuses: {},
						sources: [{ step: 0 }],
					},
					{
						attempt: 2,
						callIndex: 12,
						toolIndex: 0,
						requested: { current: 1, history: 0 },
						readAttempts: 1,
						preparedUnits: 0,
						preparedBytes: 35,
						delivery: "unconfirmed",
						deduplicatedUnits: 1,
						statuses: { shown: 1 },
					},
				],
			},
		},
	],
} satisfies RouterTrajectoryContext;

const handoffNode = {
	sequence: "61",
	operation_id: "previous-operation",
	operation_sequence: 1,
	operation_state: "completed",
	created_at: "2026-11-23T01:30:09.278Z",
	payload: {
		schemaVersion: 1,
		mode: "replace" as const,
		committed: true,
		limitations: [],
		evidenceRefs: [],
		readBackRange: { sequenceStart: "6", sequenceEnd: "60" },
	},
};

function renderHandoffPanel(trajectory: RouterTrajectoryContext) {
	return renderToStaticMarkup(
		<RouterRefoldHandoffPanel
			context={trajectory}
			diagnostics={readRouterContext(trajectory)}
			operations={[]}
			records={[]}
			contextByCall={new Map()}
			modelCalls={new Map()}
			ledgerComplete
			loading={false}
			focus={{ type: "handoff", key: "1" }}
			onSelectCall={() => {}}
			onSelectRecord={() => {}}
		/>,
	);
}

test("the Handoff panel labels a historical candidate with no decision report as unrecorded", () => {
	const html = renderHandoffPanel({
		status: "not_recorded",
		operation_sequence: 2,
		events: [],
		handoffs: [handoffNode],
	});
	expect(html).toContain("Operation 2 · 历史继承");
	expect(html).toContain("继承决策未记录");
	expect(html).toContain("Handoff #61");
	expect(html).toContain("2026-11-23 09:30:09.278");
	expect(html).toContain("<dt>实际采用</dt><dd>未记录</dd>");
	expect(html).not.toContain("<dt>原因</dt>");
});

test("the Handoff panel shows the recorded choice, validation detail and execution source", () => {
	const html = renderHandoffPanel({
		status: "not_recorded",
		operation_sequence: 3,
		events: [],
		handoffs: [handoffNode],
		inheritance: {
			sequence: "75",
			created_at: "2026-11-23T01:59:49.926Z",
			payload: {
				schemaVersion: 1,
				operationSequence: 3,
				protocolVersion: "refold-pi/v1",
				path: "projection",
				restoreAvailable: true,
				execution: {
					snapshotVersion: 2,
					capabilityRevision: 1,
					snapshotHash: "snapshot-fingerprint",
					workerFingerprint: "worker-fingerprint",
				},
				inheritance: [
					{
						operationSequence: 1,
						handoffSequence: "61",
						handoffMode: "replace",
						committedSequence: "62",
						mode: "original",
						source: "raw_history",
						reason: "invalid_handoff",
						detail: "invalid_sources",
					},
					{ operationSequence: 2, handoffSequence: "69", handoffMode: "replace", mode: "full", source: "handoff" },
				],
				omittedInheritance: 0,
			},
		},
	});
	expect(html).toContain("<dt>实际采用</dt><dd>原始历史</dd>");
	expect(html).toContain("Handoff 校验未通过 · 已提交来源或证据未通过核验");
	expect(html).toContain("当时提交水位");
	expect(html).toContain("完整 Handoff（full）");
	expect(html).toContain("Handoff #69");
	expect(html).toContain("2026-11-23 09:59:49.926");
	expect(html).toContain("worker-fingerprint");
	expect(html).not.toContain("继承决策未记录");
});

const fold = context.events[1];
if (fold.type !== "context.fold") throw new Error("missing Folding fixture");

function overview(value?: RouterTrajectoryContext) {
	return renderToStaticMarkup(
		<RouterRefoldHandoffPanel
			operations={[]}
			records={[]}
			contextByCall={new Map()}
			focus={null}
			onSelectRecord={() => {}}
			context={value}
			diagnostics={readRouterContext(value)}
			modelCalls={new Map([[7, { input_tokens: 4300 }]])}
			ledgerComplete={false}
			loading={false}
			onSelectCall={() => {}}
		/>,
	);
}

test("labels the origin of a STALE judgment separately from the request whose view was folded", () => {
	const diagnostics = readRouterContext(context);
	const origin = renderToStaticMarkup(<RouterCallContext callIndex={6} diagnostics={diagnostics} />);
	expect(origin).toContain("该调用产生的 STALE 判定");
	expect(origin).toContain("Step 5 · 源调用 #6 · 非空 STALE");
	expect(origin).not.toContain("发包前处理的 STALE 判定");
	expect(origin).toContain("本次请求的 Context 视图未记录");
	const dispatched = renderToStaticMarkup(
		<RouterCallContext
			callIndex={7}
			diagnostics={diagnostics}
			usage={{ input_tokens: 4300, output_tokens: 87, cache_read_tokens: 0, cache_write_tokens: null }}
		/>,
	);
	expect(dispatched).toContain("发包前处理的 STALE 判定");
	expect(dispatched).toContain("STALE 空值");
	expect(dispatched).toContain("3,182");
	expect(dispatched).toContain("2,630");
	expect(dispatched).toContain("4,300");
	expect(dispatched).toContain("0 / 未知");
	expect(dispatched).toContain("尚未越过最终边界 Step 4");
	expect(dispatched).toContain("窗外 2 / 无效 1，具体编号未记录");
	expect(dispatched).toContain("逐 Step 普通文本、仅工具调用和 PROGRESS 分类未记录");
});

test("displays verified restore delivery, history projection, budget and overflow independently", () => {
	const html = overview(context);
	expect(html).not.toContain("完整诊断指标与调用关联");
	expect(html).not.toContain('aria-label="上下文诊断"');
	for (const fact of [
		"已确认交付",
		"已交付 372 字节",
		"去重 1",
		"未确认交付",
		"shown",
		"来源 · Step 0",
		"已提交",
		"#37 · fallback",
		"前序 Operation 1 · 原始历史",
		"前序 Handoff 为 fallback",
		"可用 3,000",
		"CONTEXT_BUDGET_EXCEEDED",
		"触发调用 #6",
		"映射失效 调用 #8",
	]) {
		expect(html).toContain(fact);
	}
});

test("keeps missing, complete zero-folding and incomplete diagnostics distinguishable", () => {
	const clean = {
		...fold.payload,
		requests: { ...fold.payload.requests, confirmedFoldedCount: 0, overflow: [], viewSamples: [] },
	};
	expect(overview()).toContain('data-status="未记录"');
	expect(overview({ status: "not_recorded", events: [] })).toContain('data-status="未记录"');
	expect(overview({ status: "recorded", events: [{ ...fold, payload: clean }] })).toContain('data-status="未触发"');
	expect(
		overview({ status: "recorded", events: [{ ...fold, payload: { ...clean, coverage: "partial" } }] }),
	).toContain('data-status="数据不完整"');
	expect(
		overview({ status: "recorded", events: [{ ...fold, payload: { ...clean, coverage: "missing" } }] }),
	).toContain("诊断事件已保存，执行报告缺失");
});
