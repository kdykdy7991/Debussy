import type { TransactionSql } from "postgres";
import { z } from "zod";
import { type ContextProtocolVersion, REFOLD_PROTOCOL_VERSION } from "./context-folding/fold-protocol.ts";
import type { ContextReport } from "./context-folding/folding-state.ts";
import {
	contentBytes,
	HISTORY_HANDLE_PREVIEW,
	jsonRecord,
	MAX_RESTORE_BYTES,
	RESTORE_STATUS_BYTES,
	storedHistoryContent,
} from "./context-folding/recovery-content.ts";

type ReadBackRange = { sequenceStart: string; sequenceEnd: string };
type EvidenceRef = { kind: "tool.result"; sequence: string };

export interface OperationHandoff {
	readonly schemaVersion: 1;
	readonly mode: "replace" | "fallback";
	readonly conclusion: string;
	readonly progress: ContextReport["progress"];
	readonly evidenceRefs: readonly EvidenceRef[];
	readonly openItems: readonly string[];
	readonly constraints: readonly string[];
	readonly readBackRange: ReadBackRange | null;
	readonly limitations: readonly string[];
	readonly flags?: { readonly progressClipped: true };
}

interface HandoffDraft {
	readonly data: OperationHandoff;
	readonly evidence: readonly string[];
}

export interface HandoffSources {
	readonly range: ReadBackRange | null;
	readonly unreadable: boolean;
	readonly hasUnpairedTools: boolean;
	readonly limited: boolean;
	readonly matchesFinal: boolean;
	readonly evidenceRefs: readonly EvidenceRef[];
	readonly missingEvidence: boolean;
}

const EMPTY_HANDOFF = {
	schemaVersion: 1,
	mode: "fallback",
	conclusion: "",
	progress: [],
	evidenceRefs: [],
	openItems: [],
	constraints: [],
	readBackRange: null,
	limitations: [],
} as const satisfies OperationHandoff;

const MAX_CONCLUSION = 2000;
const MAX_LINE = 240;
const MAX_PROGRESS = 20;
const MAX_EVIDENCE = 50;
const MAX_ITEMS = 10;
const SAFE_LIMITATIONS = [
	"progress_clipped", "open_items_not_identified", "constraints_not_identified",
	"evidence_not_identified", "source_content_limited",
] as const;
const sequenceSchema = z.string().refine((v) => /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9_223_372_036_854_775_807n);
const boundedText = (length: number) => z.string().refine((value) => value.trim().length > 0 && Array.from(value).length <= length);
const replaceHandoffSchema = z.object({
	schemaVersion: z.literal(1),
	mode: z.literal("replace"),
	conclusion: boundedText(MAX_CONCLUSION),
	progress: z.array(z.object({ step: z.number().int().nonnegative().safe(), text: boundedText(MAX_LINE) }).strict()).max(MAX_PROGRESS),
	evidenceRefs: z.array(z.object({ kind: z.literal("tool.result"), sequence: sequenceSchema }).strict()).max(MAX_EVIDENCE),
	openItems: z.array(boundedText(MAX_LINE)).max(MAX_ITEMS),
	constraints: z.array(boundedText(MAX_LINE)).max(MAX_ITEMS),
	readBackRange: z.object({ sequenceStart: sequenceSchema, sequenceEnd: sequenceSchema }).strict(),
	limitations: z.array(z.enum(SAFE_LIMITATIONS)).max(SAFE_LIMITATIONS.length),
	flags: z.object({ progressClipped: z.literal(true) }).strict().optional(),
}).strict();

function explicitFields(text: string) {
	const evidence = new Set<string>();
	const openItems = new Set<string>();
	const constraints = new Set<string>();
	let missing = false;
	let fence: string | undefined;
	for (const line of text.split(/\r\n|\n|\r/)) {
		const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (delimiter) {
			const [, marker, rest] = delimiter;
			if (!fence) fence = marker;
			else if (marker.startsWith(fence) && !rest.trim()) fence = undefined;
			continue;
		}
		if (fence) continue;
		const match = /^ {0,3}(evidence|证据|open items?|未完成事项|constraints?|约束)[ \t]*[:：][ \t]*(.*)$/i.exec(line);
		if (!match) continue;
		const name = match[1].toLowerCase();
		const value = match[2].trim();
		const target =
			name === "evidence" || name === "证据"
				? evidence
				: name.startsWith("open") || name === "未完成事项"
					? openItems
					: constraints;
		const limit = target === evidence ? MAX_EVIDENCE : MAX_ITEMS;
		if (
			!value ||
			(target !== evidence && Array.from(value).length > MAX_LINE) ||
			(!target.has(value) && target.size === limit)
		) {
			missing = true;
			continue;
		}
		target.add(value);
	}
	return { evidence: [...evidence], openItems: [...openItems], constraints: [...constraints], missing };
}

type CommittedHandoffSource = {
	tenantId: string;
	taskId: string;
	operationId: string;
	sequence: string;
	committed: string;
	result: unknown;
	payload: unknown;
};

export type CommittedHandoffRejection =
	| "invalid_payload"
	| "conclusion_mismatch"
	| "invalid_references"
	| "explicit_fields_mismatch"
	| "invalid_sources";

type CommittedHandoffCheck =
	| { data: z.infer<typeof replaceHandoffSchema>; rejection?: never }
	| { data?: never; rejection: CommittedHandoffRejection };

/** A replace event is a candidate until its committed sources have been verified again. */
export async function checkCommittedHandoff(
	tx: TransactionSql,
	source: CommittedHandoffSource,
): Promise<CommittedHandoffCheck> {
	const parsed = replaceHandoffSchema.safeParse(source.payload);
	if (!parsed.success) return { rejection: "invalid_payload" };
	const data = parsed.data;
	const range = data.readBackRange;
	const lastSource = BigInt(range.sequenceEnd);
	if (data.conclusion !== source.result) return { rejection: "conclusion_mismatch" };
	if (
		BigInt(range.sequenceStart) > lastSource ||
		lastSource >= BigInt(source.sequence) ||
		BigInt(source.sequence) > BigInt(source.committed) ||
		new Set(data.evidenceRefs.map(({ sequence }) => sequence)).size !== data.evidenceRefs.length
	)
		return { rejection: "invalid_references" };
	const fields = explicitFields(data.conclusion);
	if (
		fields.missing ||
		JSON.stringify(fields.openItems) !== JSON.stringify(data.openItems) ||
		JSON.stringify(fields.constraints) !== JSON.stringify(data.constraints)
	)
		return { rejection: "explicit_fields_mismatch" };
	const facts = await readHandoffSources(tx, { ...source, throughSequence: source.committed }, undefined, fields.evidence);
	if (
		!facts ||
		facts.unreadable ||
		facts.hasUnpairedTools ||
		facts.missingEvidence ||
		facts.range?.sequenceStart !== range.sequenceStart ||
		facts.range.sequenceEnd !== range.sequenceEnd ||
		facts.evidenceRefs.length !== data.evidenceRefs.length ||
		facts.evidenceRefs.some(({ sequence }, i) => sequence !== data.evidenceRefs[i].sequence)
	)
		return { rejection: "invalid_sources" };
	return { data };
}

export async function validateCommittedHandoff(tx: TransactionSql, source: CommittedHandoffSource) {
	return (await checkCommittedHandoff(tx, source)).data;
}

export function prepareOperationHandoff(
	projected: string,
	report: ContextReport | undefined,
	pendingToolCalls: boolean,
	protocolVersion: ContextProtocolVersion = REFOLD_PROTOCOL_VERSION,
): HandoffDraft {
	try {
		const limitations = new Set<string>();
		const reportMatches = report?.protocolVersion === protocolVersion;
		const final = reportMatches ? report.finalAssistant : undefined;
		const matched =
			final?.status === "matched" &&
			final.id.length > 0 &&
			Number.isSafeInteger(final.callIndex) &&
			final.callIndex > 0;
		const validConclusion = projected.trim().length > 0 && Array.from(projected).length <= MAX_CONCLUSION;
		if (!projected.trim()) limitations.add("empty_conclusion");
		else if (!validConclusion) limitations.add("conclusion_over_limit");
		if (!matched) limitations.add("final_assistant_unconfirmed");
		else if (final.stopReason !== "stop") limitations.add("final_response_incomplete");
		if (pendingToolCalls || (matched && final.hasToolCalls) || report?.toolHistory === "incomplete") {
			limitations.add("unfinished_tool_calls");
		} else if (report?.toolHistory !== "complete") {
			limitations.add("tool_history_unconfirmed");
		}
		if (report?.finalContainsKnownSecret) limitations.add("sensitive_conclusion");
		const conclusion = matched && validConclusion && !report?.finalContainsKnownSecret ? projected : "";
		const fields = explicitFields(conclusion);
		if (fields.missing) limitations.add("explicit_fields_incomplete");
		const mode = limitations.size === 0 ? "replace" : "fallback";

		const progress: { step: number; text: string }[] = [];
		let progressClipped = reportMatches && report.progressClipped;
		if (reportMatches) {
			for (const item of report.progress) {
				if (
					!Number.isSafeInteger(item.step) ||
					item.step < 0 ||
					typeof item.text !== "string" ||
					!item.text.trim()
				) {
					progressClipped = true;
					continue;
				}
				const chars = Array.from(item.text);
				progressClipped ||= chars.length > MAX_LINE;
				progress.push({ step: item.step, text: chars.slice(0, MAX_LINE).join("") });
			}
		}
		progressClipped ||= progress.length > MAX_PROGRESS;
		if (progressClipped) limitations.add("progress_clipped");
		if (!fields.openItems.length) limitations.add("open_items_not_identified");
		if (!fields.constraints.length) limitations.add("constraints_not_identified");
		return {
			data: {
				...EMPTY_HANDOFF,
				mode,
				conclusion,
				progress: progress.slice(-MAX_PROGRESS),
				openItems: fields.openItems,
				constraints: fields.constraints,
				limitations: [...limitations],
				...(progressClipped && { flags: { progressClipped: true } }),
			},
			evidence: fields.evidence,
		};
	} catch {
		return { data: { ...EMPTY_HANDOFF, limitations: ["construction_failed"] }, evidence: [] };
	}
}

export function completeOperationHandoff(draft: HandoffDraft, sources: HandoffSources | undefined): OperationHandoff {
	if (!sources) return { ...EMPTY_HANDOFF, limitations: ["construction_failed"] };
	const limitations = new Set(draft.data.limitations);
	let mode = draft.data.mode;
	if (!sources.matchesFinal || !sources.range || sources.unreadable) {
		limitations.add("source_history_unavailable");
		mode = "fallback";
	}
	if (sources.hasUnpairedTools) {
		limitations.add("unfinished_tool_calls");
		mode = "fallback";
	}
	if (sources.missingEvidence) {
		limitations.add("explicit_evidence_unverified");
		mode = "fallback";
	}
	if (!sources.evidenceRefs.length) limitations.add("evidence_not_identified");
	if (sources.limited) limitations.add("source_content_limited");
	return {
		...draft.data,
		mode,
		limitations: [...limitations],
		readBackRange: sources.hasUnpairedTools || sources.unreadable ? null : sources.range,
		evidenceRefs: sources.evidenceRefs,
	};
}

/** Reads actual source rows under the caller's Task lock. Completion has not been committed yet. */
export async function readHandoffSources(
	tx: TransactionSql,
	scope: { tenantId: string; taskId: string; operationId: string; throughSequence: string },
	finalStoredText: string | undefined,
	evidence: readonly string[],
): Promise<HandoffSources | undefined> {
	const rows = tx
		.unsafe(
			`select e.sequence::text,event_type,
			payload->>'toolCallId' as call_id,
			jsonb_build_array(payload->'tool_name',payload->'server_id',payload->'provider')::text as tool_identity,
			case when event_type<>'tool.call' and octet_length(payload::text) <= $5::integer then payload end as contents,
			event_type='assistant.message' and payload->>'text'=$6::text as final_match
		 from router_task_events e
		 where tenant_id=$1 and task_id=$2 and operation_id=$3 and sequence<=$4::bigint
		   and not public_visible and event_type in ('assistant.message','tool.call','tool.result')
		 order by e.sequence`,
			[
				scope.tenantId,
				scope.taskId,
				scope.operationId,
				scope.throughSequence,
				MAX_RESTORE_BYTES,
				finalStoredText ?? null,
			],
		)
		.cursor(16);
	const calls = new Map<string, { identity: string; complete: boolean }>();
	const expected = new Map<string, string | null | undefined>(evidence.map((text) => [text, undefined]));
	let firstSequence: string | undefined;
	let lastSequence: string | undefined;
	let matchesFinal = false;
	let unreadable = false;
	let hasUnpairedTools = false;
	let limited = false;
	for await (const batch of rows) {
		try {
			for (const row of batch) {
				const sequence = String(row.sequence);
				const identity = String(row.tool_identity);
				const id = row.call_id;
				if (row.event_type === "tool.call") {
					if (typeof id !== "string" || !id || calls.has(id)) hasUnpairedTools = true;
					else calls.set(id, { identity, complete: false });
					continue;
				}
				const call = typeof id === "string" ? calls.get(id) : undefined;
				const eventType = row.event_type === "assistant.message" ? "assistant.message" : "tool.result";
				if (eventType === "tool.result") {
					if (!call || call.complete || call.identity !== identity) {
						hasUnpairedTools = true;
						continue;
					}
					call.complete = true;
				} else {
					matchesFinal = row.final_match === true;
				}
				const blocks = storedHistoryContent(HISTORY_HANDLE_PREVIEW, eventType, row.contents);
				if (!blocks || contentBytes(blocks) > MAX_RESTORE_BYTES - RESTORE_STATUS_BYTES) {
					unreadable = true;
					continue;
				}
				firstSequence ??= sequence;
				lastSequence = sequence;
				if (eventType !== "tool.result") continue;
				const payload = jsonRecord(row.contents);
				if (payload?.isError === true || payload?.truncated === true) {
					limited = true;
					continue;
				}
				if (!expected.size) continue;
				for (const block of blocks.slice(1)) {
					if (block.type !== "text") continue;
					const texts = [block.text];
					// The MCP adapter wraps retained text with its server attribution.
					if (typeof payload?.server_id === "string" && block.text.startsWith("{")) {
						try {
							const wrapped = jsonRecord(JSON.parse(block.text));
							if (
								jsonRecord(wrapped?.source)?.mcp_server_id === payload.server_id &&
								Array.isArray(wrapped?.content)
							) {
								for (const value of wrapped.content) {
									const part = jsonRecord(value);
									if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
								}
							}
						} catch {
							// Plain text that happens to start with "{" can still match exactly.
						}
					}
					for (const text of texts) {
						const key = text.trim();
						if (!expected.has(key)) continue;
						const previous = expected.get(key);
						if (previous !== sequence) expected.set(key, previous === undefined ? sequence : null);
					}
				}
			}
		} catch {
			// A local construction failure degrades. Cursor/SQL errors propagate to the completion transaction.
			return undefined;
		}
	}
	hasUnpairedTools ||= [...calls.values()].some((call) => !call.complete);
	const resolved = [...expected.values()];
	const evidenceRefs = hasUnpairedTools
		? []
		: [...new Set(resolved)].flatMap((sequence): EvidenceRef[] =>
				sequence ? [{ kind: "tool.result", sequence }] : [],
			);
	return {
		range: firstSequence && lastSequence ? { sequenceStart: firstSequence, sequenceEnd: lastSequence } : null,
		unreadable,
		hasUnpairedTools,
		limited,
		matchesFinal,
		evidenceRefs,
		missingEvidence: resolved.some((sequence) => !sequence) || (expected.size > 0 && hasUnpairedTools),
	};
}
