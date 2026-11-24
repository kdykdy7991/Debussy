import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TranscriptProgress } from "@earendil-works/pi-protocol";
import { sha256Hex } from "../../publishing/runtime-spec/hash.ts";
import type { LlmCallTrace } from "../../types.ts";
import type { ContextDiagnostics, StaleObservation } from "./diagnostics.ts";
import {
	assistantText,
	type ContextProtocolVersion,
	FOLD_WINDOW,
	HANDOFF_ONLY_VERSION,
	parseFoldMarkers,
	REFOLD_PROTOCOL_VERSION,
} from "./fold-protocol.ts";
import {
	contentBytes,
	isToolResultTruncated,
	jsonRecord,
	MAX_RESTORE_BYTES,
	RESTORE_HISTORY_TOOL,
	RESTORE_STATUS_BYTES,
	stepContent,
	type RecoveryBlock,
} from "./recovery-content.ts";

const REPORT_LIMIT = 20;
const MAX_PROGRESS_CHARS = 240;
type AgentMessage = AgentSession["agent"]["state"]["messages"][number];

interface Step {
	readonly number: number;
	readonly start: number;
	end: number;
	complete: boolean;
	pending: boolean;
	recoverable: boolean;
	stale: boolean;
	folded: boolean;
	readonly toolCalls: ReadonlyMap<string, string>;
	readonly progress?: string;
}

interface FoldCard {
	end: number;
	readonly message: AgentMessage;
}

type DegradedReason =
	| "input_anchor_mismatch"
	| "message_prefix_changed"
	| "malformed_tool_order"
	| "hook_error"
	| "restore_unavailable";

export type StepRecovery =
	| { status: "shown" | "invalid" | "incomplete" | "protected" | "mapping_invalid" }
	| { status: "restored"; content: RecoveryBlock[] };

type FinalAssistant =
	| { readonly status: "unknown" }
	| {
			readonly status: "matched";
			readonly id: string;
			readonly callIndex: number;
			readonly stopReason: AssistantMessage["stopReason"];
			readonly hasToolCalls: boolean;
	  };

export interface ContextReport {
	readonly protocolVersion: ContextProtocolVersion;
	readonly progress: readonly { readonly step: number; readonly text: string }[];
	readonly progressClipped: boolean;
	readonly finalAssistant: FinalAssistant;
	readonly finalContainsKnownSecret: boolean;
	readonly toolHistory: "complete" | "incomplete" | "unknown";
	readonly folding: {
		readonly stepCount: number;
		readonly boundary: number;
		readonly foldingPasses: number;
		readonly foldedCount: number;
		readonly foldedSteps: readonly number[];
		readonly missingProgress: number;
		readonly invalidStale: number;
		readonly outOfWindow: number;
		readonly protectedStale: number;
		readonly degradedReason?: DegradedReason;
	};
}

function pendingResult(result: ToolResultMessage): boolean {
	const details = jsonRecord(result.details);
	return (
		details?.requiresFollowUp === true ||
		details?.status === "pending" ||
		details?.status === "running" ||
		details?.status === "retrying"
	);
}

function protectedResult(result: ToolResultMessage): boolean {
	return (
		result.isError ||
		(result.addedToolNames?.length ?? 0) > 0 ||
		isToolResultTruncated(result.toolName, result) ||
		jsonRecord(result.details)?.recoverable === false ||
		pendingResult(result) ||
		result.content.some((part) =>
			part.type === "text"
				? typeof part.text !== "string"
				: part.type !== "image" || typeof part.mimeType !== "string" || typeof part.data !== "string",
		)
	);
}

function paired(step: Step, assistant: AssistantMessage, results: readonly ToolResultMessage[]): boolean {
	const calls = assistant.content.filter((part) => part.type === "toolCall");
	return (
		calls.length === step.toolCalls.size &&
		results.length === calls.length &&
		new Set(results.map((result) => result.toolCallId)).size === results.length &&
		calls.every(({ id, name }) => step.toolCalls.get(id) === name) &&
		results.every((result) => step.toolCalls.get(result.toolCallId) === result.toolName)
	);
}

/** State for one temporary Router session. It never retains input message objects. */
export class FoldingState {
	readonly protocolVersion: ContextProtocolVersion;
	private anchor: number;
	private readonly inputHash: string;
	private readonly diagnostics?: ContextDiagnostics;
	private staleThisView: StaleObservation[] = [];
	private staleOmitted = 0;
	private readonly recoveryBytes: number;
	private readonly fingerprints: string[] = [];
	private readonly steps: Step[] = [];
	private readonly toolOwners = new Map<string, number>();
	private readonly cards = new Map<number, FoldCard>();
	private readonly progress: { step: number; text: string }[] = [];
	private readonly foldedSteps: number[] = [];
	private readonly responseIds = new Set<string>();
	private readonly finishedIds = new Set<string>();
	private cursor: number;
	private completedPrefix = 0;
	private stepCount = 0;
	private boundary = 0;
	private foldingPasses = 0;
	private foldedCount = 0;
	private missingProgress = 0;
	private invalidStale = 0;
	private outOfWindow = 0;
	private protectedStale = 0;
	private progressClipped = false;
	private degradedReason?: DegradedReason;
	private lastResponse?: Extract<FinalAssistant, { status: "matched" }> & { textHash: string };
	private lastFinished?: { id: string; textHash: string; stopReason: AssistantMessage["stopReason"] };
	private isSensitiveProgress?: (text: string) => boolean;
	private closed = false;

	constructor(
		input: string,
		inheritedMessageCount: number,
		toolResultMaxBytes: number,
		isSensitiveProgress?: (text: string) => boolean,
		diagnostics?: ContextDiagnostics,
		protocolVersion: ContextProtocolVersion = REFOLD_PROTOCOL_VERSION,
	) {
		this.protocolVersion = protocolVersion;
		this.anchor = inheritedMessageCount;
		this.cursor = inheritedMessageCount + 1;
		this.inputHash = sha256Hex(input);
		this.recoveryBytes = Math.min(toolResultMaxBytes, MAX_RESTORE_BYTES) - RESTORE_STATUS_BYTES;
		this.isSensitiveProgress = isSensitiveProgress;
		this.diagnostics = diagnostics;
	}

	setInheritedMessageCount(count: number): void {
		if (this.fingerprints.length || this.closed) throw new Error("Router context is already in use");
		this.anchor = count;
		this.cursor = count + 1;
	}

	render(messages: AgentMessage[]): AgentMessage[] {
		this.staleThisView = [];
		this.staleOmitted = 0;
		return this.capture(messages, this.renderViewForRequest(messages));
	}

	private capture(original: AgentMessage[], view: AgentMessage[]): AgentMessage[] {
		if (!this.diagnostics) return view;
		const protectedSteps: number[] = [];
		let protectedStepsOmitted = 0;
		for (let i = this.protocolVersion === HANDOFF_ONLY_VERSION ? -1 : this.steps.length - 1; i >= 0; i--) {
			const step = this.steps[i];
			if (step.recoverable) continue;
			if (protectedSteps.length < REPORT_LIMIT) protectedSteps.push(step.number);
			else protectedStepsOmitted++;
		}
		this.diagnostics.capture(
			original,
			view,
			{
				stepCount: this.stepCount,
				boundary: this.boundary,
				foldedCount: this.degradedReason ? 0 : this.foldedCount,
				recentFolded: [...this.foldedSteps],
				protectedSteps: protectedSteps.reverse(),
				protectedStepsOmitted,
				stale: [...this.staleThisView],
				staleOmitted: this.staleOmitted,
				degradedReason: this.degradedReason,
			},
			[...this.cards.values()].map((card) => card.message),
			(id) => {
				const number = this.toolOwners.get(id);
				return number !== undefined && this.steps[number]?.folded === true;
			},
		);
		return view;
	}

	private renderViewForRequest(messages: AgentMessage[]): AgentMessage[] {
		if (this.closed || this.degradedReason) return messages;
		try {
			const seen = this.fingerprints.length;
			if (seen === 0) {
				const anchor = messages[this.anchor];
				const firstText =
					anchor?.role === "user"
						? typeof anchor.content === "string"
							? anchor.content
							: anchor.content[0]?.type === "text" && anchor.content[0].text
						: undefined;
				if (
					typeof firstText !== "string" ||
					sha256Hex(firstText) !== this.inputHash ||
					messages.slice(this.anchor + 1).some((message) => message.role !== "custom")
				) {
					return this.invalidate("input_anchor_mismatch", messages);
				}
			} else if (messages.length < seen) {
				return this.invalidate("message_prefix_changed", messages);
			}
			for (let i = 0; i < messages.length; i++) {
				const fingerprint = sha256Hex(JSON.stringify(messages[i]));
				if (i < seen && fingerprint !== this.fingerprints[i]) {
					return this.invalidate("message_prefix_changed", messages);
				}
				this.fingerprints[i] = fingerprint;
			}
			if (!this.observeSteps(messages, seen)) return this.invalidate("malformed_tool_order", messages);
			while (this.steps[this.completedPrefix]?.complete) this.completedPrefix++;
			if (this.protocolVersion === HANDOFF_ONLY_VERSION) return messages;
			this.advanceBoundary(messages);
			return this.renderView(messages);
		} catch {
			return this.invalidate("hook_error", messages);
		}
	}

	private observeSteps(messages: AgentMessage[], seen: number): boolean {
		while (this.cursor < messages.length) {
			const message = messages[this.cursor];
			if (message.role === "toolResult") {
				const open = this.steps.at(-1);
				if (!open || open.end !== this.cursor || open.complete) return false;
				this.scanResults(open, messages);
				continue;
			}
			if (message.role !== "assistant") {
				this.cursor++;
				continue;
			}
			const calls = message.content.filter((part) => part.type === "toolCall");
			if (!calls.length) {
				this.cursor++;
				continue;
			}
			const number = this.steps.length;
			const toolCalls = new Map<string, string>();
			for (const { id, name } of calls) {
				if (this.toolOwners.has(id) && this.toolOwners.get(id) !== number) return false;
				toolCalls.set(id, name);
				this.toolOwners.set(id, number);
			}
			const progress = this.protocolVersion === HANDOFF_ONLY_VERSION
				? undefined
				: this.observeMarkers(message, number, toolCalls, seen);
			const step: Step = {
				number,
				start: this.cursor,
				end: this.cursor + 1,
				complete: false,
				pending: false,
				recoverable: false,
				stale: false,
				folded: false,
				toolCalls,
				progress,
			};
			this.steps.push(step);
			this.stepCount = this.steps.length;
			this.scanResults(step, messages);
		}
		return true;
	}

	private observeMarkers(message: AssistantMessage, number: number, toolCalls: ReadonlyMap<string, string>, seen: number) {
		const markers = parseFoldMarkers(assistantText(message.content), number);
		const progressChars =
			markers.progress && !this.isSensitiveProgress?.(markers.progress) ? [...markers.progress] : [];
		const progress = progressChars.slice(0, MAX_PROGRESS_CHARS).join("") || undefined;
		this.progressClipped ||= progressChars.length > MAX_PROGRESS_CHARS;
		if (progress) {
			this.progress.push({ step: number, text: progress });
			if (this.progress.length > REPORT_LIMIT) {
				this.progress.shift();
				this.progressClipped = true;
			}
		} else {
			this.missingProgress++;
		}
		this.invalidStale += markers.invalid;
		this.outOfWindow += markers.outOfWindow;
		const accepted: number[] = [];
		const protectedSteps: number[] = [];
		for (const index of markers.named) {
			const previous = this.steps[index];
			if (!previous?.recoverable || previous.end > seen || previous.folded) {
				this.protectedStale++;
				protectedSteps.push(index);
			} else {
				previous.stale = true;
				accepted.push(index);
			}
		}
		if (this.diagnostics) {
			if (this.staleThisView.length === REPORT_LIMIT) {
				this.staleThisView.shift();
				this.staleOmitted++;
			}
			this.staleThisView.push({
				step: number,
				callIndex: this.diagnostics.origin(toolCalls),
				marker: markers.staleMarker,
				accepted,
				protected: protectedSteps,
				invalid: markers.invalid,
				outOfWindow: markers.outOfWindow,
			});
		}
		return progress;
	}

	private scanResults(step: Step, messages: AgentMessage[]): void {
		const assistant = messages[step.start] as AssistantMessage;
		const results: ToolResultMessage[] = [];
		let end = step.start + 1;
		while (messages[end]?.role === "toolResult") {
			results.push(messages[end] as ToolResultMessage);
			end++;
		}
		step.complete = paired(step, assistant, results);
		step.pending = results.some(pendingResult);
		step.recoverable =
			this.protocolVersion !== HANDOFF_ONLY_VERSION &&
			step.complete &&
			(assistant.stopReason === "toolUse" || assistant.stopReason === "stop") &&
			!results.some((result) => result.toolName === RESTORE_HISTORY_TOOL) &&
			!results.some(protectedResult) &&
			contentBytes(stepContent(step.number, assistant, results)) <= this.recoveryBytes;
		step.end = end;
		this.cursor = end;
	}

	private advanceBoundary(messages: AgentMessage[]): void {
		const next = Math.max(0, FOLD_WINDOW * Math.floor((this.completedPrefix - FOLD_WINDOW) / FOLD_WINDOW));
		if (next <= this.boundary) return;
		const previousFoldedCount = this.foldedCount;
		let index = this.boundary;
		while (index < next) {
			const first = this.steps[index++];
			if (!first.stale || !first.recoverable) continue;
			const group = [first];
			while (index < next) {
				const adjacent = this.steps[index];
				if (adjacent.start !== group.at(-1)?.end || !adjacent.stale || !adjacent.recoverable) break;
				group.push(adjacent);
				index++;
			}
			const last = group[group.length - 1];
			const range = group.length === 1 ? `step ${first.number}` : `steps ${first.number}-${last.number}`;
			const note = group
				.map((step) => {
					const names = [...new Set(step.toolCalls.values())].slice(0, 3).join(", ").slice(0, 100);
					return `step ${step.number}: ${step.progress ?? "no PROGRESS"} (tools: ${names})`;
				})
				.join(" · ");
			this.cards.set(first.start, {
				end: last.end,
				message: {
					role: "user",
					content: `[context-manager] folded ${range} (historical tool data). Step references: ${group.map((step) => step.number).join(", ")}. ${note}`,
					timestamp: messages[first.start].timestamp,
				},
			});
			for (const step of group) step.folded = true;
			this.foldedCount += group.length;
			this.foldedSteps.push(...group.map((step) => step.number));
			if (this.foldedSteps.length > REPORT_LIMIT) this.foldedSteps.splice(0, this.foldedSteps.length - REPORT_LIMIT);
		}
		if (this.foldedCount !== previousFoldedCount) this.foldingPasses++;
		this.boundary = next;
	}

	private renderView(messages: AgentMessage[]): AgentMessage[] {
		const view = messages.slice(0, this.anchor + 1);
		let index = this.anchor + 1;
		for (const step of this.steps) {
			if (step.start < index) continue;
			while (index < step.start) view.push(messages[index++]);
			const card = this.cards.get(step.start);
			if (card) {
				view.push(card.message);
				index = card.end;
				continue;
			}
			while (index < step.end) {
				const message = messages[index++];
				if (step.complete && index === step.start + 2 && message.role === "toolResult") {
					view.push({
						...message,
						content: [{ type: "text", text: `[step ${step.number}]` }, ...message.content],
					});
				} else {
					view.push(message);
				}
			}
		}
		while (index < messages.length) view.push(messages[index++]);
		return view;
	}

	private invalidate(reason: DegradedReason, messages: AgentMessage[]): AgentMessage[] {
		this.degradedReason = reason;
		this.fingerprints.length = 0;
		this.steps.length = 0;
		this.toolOwners.clear();
		this.cards.clear();
		return messages;
	}

	withoutRecovery(messages: AgentMessage[]): AgentMessage[] {
		this.staleThisView = [];
		this.staleOmitted = 0;
		return this.capture(messages, this.degradedReason ? messages : this.invalidate("restore_unavailable", messages));
	}

	readStep(number: number, messages: readonly AgentMessage[]): StepRecovery {
		if (this.closed || this.degradedReason) return { status: "mapping_invalid" };
		const step = this.steps[number];
		if (!step) return { status: "invalid" };
		try {
			if (
				messages.length < this.fingerprints.length ||
				this.fingerprints.some((fingerprint, i) => sha256Hex(JSON.stringify(messages[i])) !== fingerprint)
			) {
				this.invalidate("message_prefix_changed", []);
				return { status: "mapping_invalid" };
			}
			if (!step.complete) return { status: "incomplete" };
			if (!step.recoverable) return { status: "protected" };
			if (!step.folded) return { status: "shown" };
			const assistant = messages[step.start];
			const results = messages.slice(step.start + 1, step.end).filter((item) => item.role === "toolResult");
			if (
				assistant?.role !== "assistant" ||
				results.length !== step.end - step.start - 1 ||
				!paired(step, assistant, results)
			) {
				this.invalidate("malformed_tool_order", []);
				return { status: "mapping_invalid" };
			}
			return { status: "restored", content: stepContent(number, assistant, results) };
		} catch {
			this.invalidate("hook_error", []);
			return { status: "mapping_invalid" };
		}
	}

	observeTrace(trace: LlmCallTrace): void {
		if (this.closed || trace.kind !== "response") return;
		const { message } = trace;
		const id = `assistant-${message.timestamp}`;
		this.lastResponse = this.responseIds.has(id)
			? undefined
			: {
					status: "matched",
					id,
					callIndex: trace.callIndex,
					stopReason: message.stopReason,
					hasToolCalls: message.content.some((part) => part.type === "toolCall"),
					textHash: sha256Hex(assistantText(message.content)),
				};
		this.responseIds.add(id);
	}

	observeProgress(progress: TranscriptProgress): void {
		if (this.closed || progress.type !== "item_finished" || progress.item.role !== "assistant") return;
		const { item } = progress;
		this.lastFinished =
			item.status === "complete" && !this.finishedIds.has(item.id)
				? {
						id: item.id,
						textHash: sha256Hex(assistantText(item.content)),
						stopReason: item.stopReason,
					}
				: undefined;
		this.finishedIds.add(item.id);
	}

	report(output?: string): ContextReport {
		const response = this.lastResponse;
		const finished = this.lastFinished;
		let finalAssistant: FinalAssistant = { status: "unknown" };
		if (
			output !== undefined &&
			response &&
			finished?.id === response.id &&
			finished.stopReason === response.stopReason &&
			finished.textHash === response.textHash &&
			response.textHash === sha256Hex(output)
		) {
			const { textHash: _textHash, ...matched } = response;
			finalAssistant = matched;
		}
		return {
			protocolVersion: this.protocolVersion,
			progress: this.progress.map((item) => ({ ...item })),
			progressClipped: this.progressClipped,
			finalAssistant,
			finalContainsKnownSecret: output !== undefined && this.isSensitiveProgress?.(output) === true,
			toolHistory:
				this.degradedReason || !this.fingerprints.length
					? "unknown"
					: this.completedPrefix !== this.stepCount || this.steps.some((step) => step.pending)
						? "incomplete"
						: "complete",
			folding: {
				stepCount: this.stepCount,
				boundary: this.boundary,
				foldingPasses: this.foldingPasses,
				foldedCount: this.foldedCount,
				foldedSteps: [...this.foldedSteps],
				missingProgress: this.missingProgress,
				invalidStale: this.invalidStale,
				outOfWindow: this.outOfWindow,
				protectedStale: this.protectedStale,
				...(this.degradedReason ? { degradedReason: this.degradedReason } : {}),
			},
		};
	}

	close(): void {
		this.closed = true;
		this.fingerprints.length = 0;
		this.steps.length = 0;
		this.toolOwners.clear();
		this.cards.clear();
		this.progress.length = 0;
		this.foldedSteps.length = 0;
		this.staleThisView.length = 0;
		this.responseIds.clear();
		this.finishedIds.clear();
		this.lastResponse = undefined;
		this.lastFinished = undefined;
		this.isSensitiveProgress = undefined;
	}
}
