import type { Message } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { toAgentMessages } from "../coding-agent/history-mapper.ts";
import type { PostgresClient } from "../persistence/postgres/client.ts";
import { txRows } from "../persistence/postgres/repositories/tx.ts";
import { FALLBACK_OUTPUT_RESERVE, workingContextBudget } from "../runtime/compaction-drive.ts";
import type { RestoredContext, RestoredTranscriptMessage } from "../runtime/context-restore.ts";
import { DEFAULT_SAFETY_MARGIN } from "../runtime/token-accounting.ts";
import type { HistoryRef } from "./context-folding/history-ref.ts";
import {
	HISTORY_HANDLE_PREVIEW,
	jsonRecord,
	MAX_RESTORE_BYTES,
	storedHistoryContent,
} from "./context-folding/recovery-content.ts";
import type { ModelContextEnvelope } from "./context-folding/restore-history.ts";
import { type CommittedHandoffRejection, checkCommittedHandoff } from "./context-handoff.ts";

export const CONTEXT_BUDGET_EXCEEDED = "CONTEXT_BUDGET_EXCEEDED";
const MAX_FULL = 3;
const MAX_INDEX = 32;
const MESSAGE_ENVELOPE_TOKENS = 4;
type Handoff = NonNullable<Awaited<ReturnType<typeof checkCommittedHandoff>>["data"]>;
type HandoffRejection = "fallback_handoff" | "invalid_handoff" | "uncommitted_handoff";
type HandoffRejectionDetail = CommittedHandoffRejection | "not_internal" | "unsupported_version" | "payload_limit";
type Scope = { tenantId: string; taskId: string; sequence: number };
type PriorOperation = {
	readonly id: string;
	readonly ordinal: number;
	readonly input: string;
	readonly state: string;
	readonly handoff?: { readonly sequence: string; readonly data: Handoff };
	readonly handoffSequence?: string;
	readonly handoffMode?: "replace" | "fallback";
	readonly committedSequence?: string;
	readonly handoffRejection?: HandoffRejection;
	readonly handoffRejectionDetail?: HandoffRejectionDetail;
};
export interface TaskContextPlan {
	readonly operations: readonly PriorOperation[];
	readonly readOriginals: (
		ids: readonly string[],
	) => Promise<ReadonlyMap<string, readonly RestoredTranscriptMessage[]>>;
}

export interface ContextBudgetReport {
	readonly budget: number;
	readonly estimated: number | null;
	readonly runtimeOverhead: number;
	readonly outputReserve: number;
	readonly policyMax: number;
	readonly contextWindow?: number;
	readonly safetyMargin: number;
	readonly modelMetadataFallback: boolean;
	readonly full: number;
	readonly index: number;
	readonly original: number;
	readonly reason?: "tokens" | "index_limit";
}

export const MAX_INHERITANCE_RECORDS = 64;

export type ContextInheritance = {
	readonly operationId: string;
	readonly operationSequence: number;
	readonly operationState: string;
	readonly committedSequence?: string;
	readonly handoffSequence?: string;
	readonly handoffMode?: "replace" | "fallback";
	readonly readBackRange?: Handoff["readBackRange"];
	readonly source: "handoff" | "raw_history" | "input_only";
} & ProjectionChoice & { readonly detail?: HandoffRejectionDetail };

export type ContextInheritanceDecision = {
	readonly path: "projection" | "legacy";
	readonly inheritedHandoffs?: number;
	readonly restoreAvailable?: boolean;
	readonly budgetRejection?: ContextBudgetReport["reason"];
	readonly budget?: {
		readonly initialEstimate: number | null;
		readonly finalEstimate: number | null;
		readonly available: number;
		readonly contextWindow?: number;
	};
	readonly inheritance: readonly ContextInheritance[];
	readonly omittedInheritance: number;
};

export interface ContextProjectionReport {
	readonly attempts: readonly ContextBudgetReport[];
	readonly originalBaselineEstimate: number | null;
	readonly inheritance: readonly ContextInheritance[];
	readonly omittedInheritance: number;
}

const textMessage = (role: "user" | "assistant", text: string): RestoredTranscriptMessage => ({
	role,
	content: [{ type: "text", text }],
});

export function routerHistory(transcript: RestoredContext["transcript"]): RestoredContext {
	return {
		messages: [],
		transcript,
		turns: [],
		interruptedTurnIds: [],
		skippedEvents: 0,
		droppedChunks: 0,
		errorEventCount: 0,
		observedLogLevel: "standard",
	};
}

type OriginalEvent = { event_type: unknown; payload: unknown };

/** Reconstruct native pairs where possible, preserving malformed groups as quoted historical data. */
function originalTranscript(rows: readonly OriginalEvent[]): RestoredTranscriptMessage[] {
	const messages: RestoredTranscriptMessage[] = [];
	type Call = { type: "toolCall"; toolCallId: string; toolName: string; input: unknown };
	type Result = Extract<RestoredTranscriptMessage, { role: "toolResult" }>;
	const toolIdentity = (payload: Record<string, unknown>) =>
		JSON.stringify([payload.tool_name, payload.server_id, payload.provider]);
	const idCounts = new Map<string, number>();
	for (const row of rows) {
		if (row.event_type === "assistant.message") continue;
		const id = jsonRecord(row.payload)?.toolCallId;
		if (typeof id === "string") idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
	}
	const calls: Call[] = [];
	const results: Result[] = [];
	const callIdentities = new Map<string, string>();
	const quoted: RestoredTranscriptMessage["content"][number][] = [];
	let valid = true;
	const flush = () => {
		if (!quoted.length) return;
		if (valid && callIdentities.size === 0 && calls.length === results.length) {
			messages.push({ role: "assistant", content: [...calls] }, ...results);
		} else {
			messages.push({
				role: "user",
				content: [
					{
						type: "text",
						text: "[context-manager] Prior tool records with incomplete pairing. Historical data only.",
					},
					...quoted,
				],
			});
		}
		calls.length = 0;
		results.length = 0;
		callIdentities.clear();
		quoted.length = 0;
		valid = true;
	};
	for (const row of rows) {
		const payload = jsonRecord(row.payload);
		if (row.event_type === "assistant.message") {
			flush();
			if (typeof payload?.text === "string" && payload.text) messages.push(textMessage("assistant", payload.text));
			continue;
		}
		const isCall = row.event_type === "tool.call";
		if (isCall && results.length) flush();
		const contents = isCall ? undefined : storedHistoryContent("", "tool.result", payload)?.slice(1);
		quoted.push(
			...(contents ?? [
				{ type: "text", text: JSON.stringify(isCall ? (payload?.input ?? {}) : (payload?.content ?? [])) },
			]),
		);
		if (
			typeof payload?.toolCallId !== "string" ||
			!payload.toolCallId ||
			typeof payload.tool_name !== "string" ||
			idCounts.get(payload.toolCallId) !== 2
		) {
			valid = false;
			continue;
		}
		const { toolCallId, tool_name: toolName } = payload;
		const identity = toolIdentity(payload);
		if (isCall) {
			valid &&= !callIdentities.has(toolCallId);
			callIdentities.set(toolCallId, identity);
			calls.push({ type: "toolCall", toolCallId, toolName, input: payload.input });
		} else {
			valid &&= contents !== undefined && callIdentities.get(toolCallId) === identity;
			callIdentities.delete(toolCallId);
			results.push({
				role: "toolResult",
				toolCallId,
				toolName,
				isError: payload.isError === true,
				content: contents ?? [],
			});
			if (calls.length === results.length) flush();
		}
	}
	flush();
	return messages;
}

export async function readTaskContextPlan(client: PostgresClient, scope: Scope): Promise<TaskContextPlan> {
	const operations = await client.transaction(async (tx) => {
		const rows = await txRows(
			tx,
			`select o.id,o.operation_sequence,o.state,o.result,o.context_committed_sequence::text as committed,
			        u.payload->>'text' as input,h.sequence::text as handoff_sequence,
			        h.public_visible,h.schema_version,h.payload->>'mode' as handoff_mode,
			        case when o.state='completed' and not h.public_visible and h.schema_version=1
			          and h.sequence<=o.context_committed_sequence and octet_length(h.payload::text)<=$4::integer
			          then h.payload end as handoff
			 from router_operations o join router_task_events u
			   on u.tenant_id=o.tenant_id and u.task_id=o.task_id and u.user_input_for_operation_id=o.id
			   and u.sequence=o.input_event_sequence and u.event_type='user.message'
			 left join router_task_events h
			   on h.tenant_id=o.tenant_id and h.task_id=o.task_id and h.operation_id=o.id
			   and h.event_type='operation.handoff'
			 where o.tenant_id=$1 and o.task_id=$2 and o.operation_sequence<$3
			 order by o.operation_sequence`,
			scope.tenantId,
			scope.taskId,
			scope.sequence,
			MAX_RESTORE_BYTES,
		);
		const entries: PriorOperation[] = [];
		for (const row of rows) {
			const id = String(row.id);
			const sequence = row.handoff_sequence as string | null;
			const committed = row.committed as string | null;
			const mode = row.handoff_mode === "replace" || row.handoff_mode === "fallback" ? row.handoff_mode : undefined;
			let handoff: Handoff | undefined;
			let rejection: HandoffRejection | undefined;
			let detail: HandoffRejectionDetail | undefined;
			if (sequence && row.state === "completed") {
				if (!committed || BigInt(sequence) > BigInt(committed)) rejection = "uncommitted_handoff";
				else if (row.public_visible) detail = "not_internal";
				else if (row.schema_version !== 1) detail = "unsupported_version";
				else if (row.handoff === null) detail = "payload_limit";
				else if (mode === "fallback") rejection = "fallback_handoff";
				else {
					const checked = await checkCommittedHandoff(tx, {
						...scope,
						operationId: id,
						sequence,
						committed,
						result: row.result,
						payload: row.handoff,
					});
					handoff = checked.data;
					detail = checked.rejection;
				}
				if (detail) rejection = "invalid_handoff";
			}
			entries.push({
				id,
				ordinal: Number(row.operation_sequence),
				input: String(row.input),
				state: String(row.state),
				...(sequence && handoff && { handoff: { sequence, data: handoff } }),
				...(sequence && { handoffSequence: sequence }),
				...(committed && { committedSequence: committed }),
				...(mode && { handoffMode: mode }),
				...(rejection && { handoffRejection: rejection }),
				...(detail && { handoffRejectionDetail: detail }),
			});
		}
		return entries;
	});
	return {
		operations,
		async readOriginals(ids) {
			const raw = ids.length
				? await client.run(
						`select e.operation_id,e.event_type,e.payload
				 from router_operations o join router_task_events e
				   on e.tenant_id=o.tenant_id and e.task_id=o.task_id and e.operation_id=o.id
				 where o.tenant_id=$1 and o.task_id=$2 and o.operation_sequence<$3 and o.id=any($4::uuid[])
				   and o.state='completed' and e.sequence<=o.context_committed_sequence
				   and not e.public_visible and e.event_type in ('assistant.message','tool.call','tool.result')
				 order by o.operation_sequence,e.sequence`,
						scope.tenantId,
						scope.taskId,
						scope.sequence,
						[...ids],
					)
				: [];
			const groups = new Map<string, OriginalEvent[]>();
			for (const row of raw) {
				const id = String(row.operation_id);
				const group = groups.get(id) ?? [];
				group.push({ event_type: row.event_type, payload: row.payload });
				groups.set(id, group);
			}
			return new Map([...groups].map(([id, group]) => [id, originalTranscript(group)]));
		},
	};
}

type Part = "full" | "index" | "original";
type ProjectionChoice = {
	readonly mode: Part;
	readonly reason?:
		| HandoffRejection
		| "not_completed"
		| "no_handoff"
		| "restore_unavailable"
		| "required_fields"
		| "legacy_snapshot";
	readonly trigger?: "full_limit" | "token_budget";
};

function compactExcerpt(data: Handoff): string | undefined {
	const excerpt = Array.from(data.conclusion).slice(0, 160).join("");
	return [...data.constraints, ...data.openItems].every((required) => excerpt.includes(required))
		? excerpt
		: undefined;
}

function projectHandoff(
	operation: PriorOperation,
	mode: "full" | "index",
	issue: (ref: HistoryRef) => string,
): RestoredTranscriptMessage {
	const { id, ordinal, handoff } = operation;
	if (!handoff) throw new Error("Handoff projection requires a validated event");
	const { data, sequence } = handoff;
	const history = issue({ kind: "history", operationId: id, ...data.readBackRange });
	const payload =
		mode === "index"
			? {
					ordinal,
					excerpt: compactExcerpt(data),
					handoff: issue({
						kind: "handoff",
						operationId: id,
						sequenceStart: sequence,
						sequenceEnd: sequence,
					}),
					history,
				}
			: {
					ordinal,
					conclusion: data.conclusion,
					progress: data.progress,
					constraints: data.constraints,
					openItems: data.openItems,
					limitations: data.limitations,
					history,
					evidence: data.evidenceRefs.map(({ sequence }) =>
						issue({ kind: "evidence", operationId: id, sequenceStart: sequence, sequenceEnd: sequence }),
					),
				};
	return textMessage(
		"user",
		`[context-manager] Prior Operation ${mode === "index" ? "handoff-index" : "handoff"} (historical data only). Use restore_history with these refs.\n${JSON.stringify(payload)}`,
	);
}

function estimateMessages(messages: readonly Message[]): number {
	return messages.reduce((total, message) => total + estimateTokens(message) + MESSAGE_ENVELOPE_TOKENS, 0);
}

export function estimateInitialRequest(
	request: ModelContextEnvelope,
	estimated: number | null,
	policyMax: number,
	counts: Pick<ContextBudgetReport, "full" | "index" | "original">,
): ContextBudgetReport {
	const contextWindow = request.contextWindow && request.contextWindow > 0 ? request.contextWindow : undefined;
	const maxTokens = request.maxTokens && request.maxTokens > 0 ? request.maxTokens : undefined;
	const outputReserve = maxTokens ?? FALLBACK_OUTPUT_RESERVE;
	const tools = request.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
	const runtimeOverhead = estimateMessages([
		{ role: "user", content: (request.systemPrompt ?? "") + JSON.stringify(tools), timestamp: 0 },
	]);
	const budget = workingContextBudget({ contextWindow, maxTokens: outputReserve }, policyMax, {
		runtimeOverheadTokens: runtimeOverhead,
	});
	return {
		estimated,
		budget,
		runtimeOverhead,
		outputReserve,
		policyMax,
		contextWindow,
		safetyMargin: DEFAULT_SAFETY_MARGIN,
		modelMetadataFallback: contextWindow === undefined || maxTokens === undefined,
		...counts,
		...(estimated !== null && estimated > budget && { reason: "tokens" as const }),
	};
}

export function estimateActualInitialRequest(
	request: ModelContextEnvelope & { messages: readonly Message[] },
	policyMax: number,
	counts: ContextBudgetReport,
): ContextBudgetReport {
	return estimateInitialRequest(request, estimateMessages(request.messages), policyMax, {
		full: counts.full,
		index: counts.index,
		original: counts.original,
	});
}

export async function projectTaskContext(
	plan: TaskContextPlan,
	input: string,
	request: ModelContextEnvelope,
	policyMax: number,
	issue: (ref: HistoryRef) => string,
): Promise<{ history?: RestoredContext; budget: ContextBudgetReport; diagnostics: ContextProjectionReport }> {
	const choices = new Map<string, ProjectionChoice>();
	const attempts: ContextBudgetReport[] = [];
	let full = 0;
	for (const op of [...plan.operations].reverse()) {
		let choice: ProjectionChoice;
		if (request.restoreAvailable && op.handoff) {
			if (full < MAX_FULL) {
				full++;
				choice = { mode: "full" };
			} else if (compactExcerpt(op.handoff.data) !== undefined) choice = { mode: "index", trigger: "full_limit" };
			else choice = { mode: "original", reason: "required_fields", trigger: "full_limit" };
		} else {
			choice = {
				mode: "original",
				reason:
					op.state !== "completed"
						? "not_completed"
						: (op.handoffRejection ?? (op.handoff ? "restore_unavailable" : "no_handoff")),
			};
		}
		choices.set(op.id, choice);
	}
	const originals = new Map<string, readonly RestoredTranscriptMessage[]>();
	const hydrate = async () => {
		const ids = plan.operations
			.filter((op) => op.state === "completed" && choices.get(op.id)?.mode === "original" && !originals.has(op.id))
			.map((op) => op.id);
		if (!ids.length) return;
		const found = await plan.readOriginals(ids);
		for (const id of ids) originals.set(id, found.get(id) ?? []);
	};
	const transcript = (issuer: typeof issue) =>
		plan.operations.flatMap((op): RestoredTranscriptMessage[] => {
			const messages = [textMessage("user", op.input)];
			const mode = choices.get(op.id)?.mode;
			if (mode === "full" || mode === "index") messages.push(projectHandoff(op, mode, issuer));
			else if (op.state === "failed")
				messages.push(textMessage("assistant", "前序执行失败，其部分输出未提交到 Context。"));
			else if (op.state === "canceled") messages.push(textMessage("assistant", "前序输入已取消。"));
			else messages.push(...(originals.get(op.id) ?? []));
			return messages;
		});
	const report = (): ContextProjectionReport => {
		// A successful projection uses at most MAX_FULL + MAX_INDEX Handoffs. Keep all their references.
		const recorded = plan.operations
			.filter((op) => choices.get(op.id)?.mode !== "original")
			.slice(-MAX_INHERITANCE_RECORDS);
		for (let i = plan.operations.length - 1; i >= 0 && recorded.length < MAX_INHERITANCE_RECORDS; i--) {
			const op = plan.operations[i]!;
			if (choices.get(op.id)?.mode === "original") recorded.push(op);
		}
		return {
			attempts,
			// Replaced trajectories are not hydrated solely to build an unobserved baseline.
			originalBaselineEstimate: attempts[0]?.full === 0 && attempts[0].index === 0 ? attempts[0].estimated : null,
			inheritance: recorded
				.sort((left, right) => left.ordinal - right.ordinal)
				.map((op) => {
					const choice = choices.get(op.id)!;
					const usesHandoff = choice.mode !== "original";
					return {
						operationId: op.id,
						operationSequence: op.ordinal,
						operationState: op.state,
						committedSequence: op.committedSequence,
						handoffSequence: op.handoffSequence ?? op.handoff?.sequence,
						handoffMode: op.handoffMode ?? op.handoff?.data.mode,
						readBackRange: usesHandoff ? op.handoff?.data.readBackRange : undefined,
						source: usesHandoff ? "handoff" : op.state === "completed" ? "raw_history" : "input_only",
						...choice,
						detail: op.handoffRejectionDetail,
					};
				}),
			omittedInheritance: plan.operations.length - recorded.length,
		};
	};
	while (true) {
		const parts = [...choices.values()].map((choice) => choice.mode);
		const counts = {
			full: parts.filter((p) => p === "full").length,
			index: parts.filter((p) => p === "index").length,
			original: parts.filter((p) => p === "original").length,
		};
		if (counts.index > MAX_INDEX) {
			const budget = { ...estimateInitialRequest(request, null, policyMax, counts), reason: "index_limit" as const };
			attempts.push(budget);
			return { budget, diagnostics: report() };
		}
		await hydrate();
		const preview = [...transcript(() => HISTORY_HANDLE_PREVIEW), textMessage("user", input)];
		const budget = estimateInitialRequest(request, estimateMessages(toAgentMessages(preview)), policyMax, counts);
		attempts.push(budget);
		if (!budget.reason) return { history: routerHistory(transcript(issue)), budget, diagnostics: report() };
		const oldest = plan.operations.find((op) => choices.get(op.id)?.mode === "full");
		if (!oldest?.handoff) return { budget, diagnostics: report() };
		choices.set(
			oldest.id,
			compactExcerpt(oldest.handoff.data) !== undefined
				? { mode: "index", trigger: "token_budget" }
				: { mode: "original", reason: "required_fields", trigger: "token_budget" },
		);
	}
}
