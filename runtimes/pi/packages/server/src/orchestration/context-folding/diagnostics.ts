import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { type AgentSession, type AgentSessionEvent, estimateTokens } from "@earendil-works/pi-coding-agent";

type AgentMessage = AgentSession["agent"]["state"]["messages"][number];
type OverflowEvent = Extract<AgentSessionEvent, { type: "compaction_start" | "compaction_end" }>;
export const REQUEST_SAMPLE_LIMIT = 64;
export const DETAIL_SAMPLE_LIMIT = 20;

export interface StaleObservation {
	readonly step: number;
	readonly callIndex: number | null;
	readonly marker: "missing" | "empty" | "present";
	readonly accepted: readonly number[];
	readonly protected: readonly number[];
	readonly invalid: number;
	readonly outOfWindow: number;
}

interface ViewState {
	readonly stepCount: number;
	readonly boundary: number;
	readonly foldedCount: number;
	readonly recentFolded: readonly number[];
	readonly protectedSteps: readonly number[];
	readonly protectedStepsOmitted: number;
	readonly stale: readonly StaleObservation[];
	readonly staleOmitted: number;
	readonly degradedReason?: string;
}

function size(messages: readonly AgentMessage[]) {
	return { messages: messages.length, estimatedTokens: messages.reduce((sum, m) => sum + estimateTokens(m) + 4, 0) };
}

interface ContextView extends ViewState {
	readonly before: ReturnType<typeof size>;
	readonly after: ReturnType<typeof size>;
}

interface RequestSample extends Omit<ContextView, "recentFolded"> {
	readonly callIndex: number;
	readonly newFoldedCount: number;
	readonly newFoldedSteps: readonly number[];
	readonly modelMessages: number;
	readonly modelEstimatedTokens: number;
	readonly mappingInvalidated: boolean;
	readonly overflowAttempt?: number;
}

interface OverflowSample {
	readonly attempt: number;
	readonly triggerCallIndex: number | null;
	outcome: "incomplete" | "succeeded" | "failed" | "aborted";
	willRetry?: boolean;
	summaryCallCount: number;
	firstSummaryCallIndex?: number;
	lastSummaryCallIndex?: number;
	retryCallIndex?: number;
	retryExhausted?: boolean;
	retryOverflowCallIndex?: number | null;
	tokensBefore?: number;
	estimatedTokensAfter?: number;
	mappingInvalidatedAt?: number;
}

/** Operation-local telemetry. Array identities link the hook, conversion and dispatched request. */
export class ContextDiagnostics {
	private view?: {
		source: WeakRef<AgentMessage[]>;
		sample: ContextView;
		cards: WeakSet<AgentMessage>;
		cardCount: number;
		isFoldedTool: (id: string) => boolean;
	};
	private converted?: { messages: WeakRef<readonly Message[]>; sample: ContextView; estimatedTokens: number };
	private readonly requests: RequestSample[] = [];
	private readonly overflow: OverflowSample[] = [];
	private readonly responseIndexes = new WeakMap<AssistantMessage, number>();
	private readonly toolOrigins = new Map<string, { callIndex: number; name: string } | null>();
	private activeOverflow?: OverflowSample;
	private retryOverflow?: OverflowSample;
	private lastCompaction?: OverflowSample;
	private lastNativeCall: number | null = null;
	private requestCount = 0;
	private viewCount = 0;
	private unmatchedCalls = 0;
	private foldingRequests = 0;
	private confirmedFoldedCount = 0;

	get confirmedSteps(): number {
		return this.confirmedFoldedCount;
	}
	private overflowCount = 0;
	private overflowWithoutStart = 0;
	private invalidationRecorded = false;
	private closed = false;

	capture(
		before: AgentMessage[],
		after: AgentMessage[],
		state: ViewState,
		cards: readonly AgentMessage[],
		isFoldedTool: (id: string) => boolean,
	): void {
		if (this.closed) return;
		this.view = undefined;
		this.converted = undefined;
		try {
			this.view = {
				source: new WeakRef(after),
				sample: { ...state, before: size(before), after: size(after) },
				cards: new WeakSet(cards),
				cardCount: cards.length,
				isFoldedTool,
			};
		} catch {
			// Estimation is best effort; the original hook result continues unchanged.
		}
	}

	observeConversion(source: AgentMessage[], messages: readonly Message[]): void {
		const view = this.view;
		this.view = undefined;
		if (view?.source.deref() !== source) return;
		if (view.cardCount > 0) {
			let cardCount = 0;
			for (const message of messages) {
				if (view.cards.has(message)) cardCount++;
				if (message.role === "toolResult" && view.isFoldedTool(message.toolCallId)) return;
				if (
					message.role === "assistant" &&
					message.content.some((part) => part.type === "toolCall" && view.isFoldedTool(part.id))
				)
					return;
			}
			if (view.cardCount !== cardCount) return;
		}
		try {
			this.converted = {
				messages: new WeakRef(messages),
				sample: view.sample,
				estimatedTokens: size(messages).estimatedTokens,
			};
		} catch {
			// Leave this conversion unmatched if its message estimate is unavailable.
		}
	}

	dispatch(callIndex: number, messages: readonly Message[]): void {
		if (this.closed) return;
		this.requestCount++;
		if (this.activeOverflow) {
			this.activeOverflow.summaryCallCount++;
			this.activeOverflow.firstSummaryCallIndex ??= callIndex;
			this.activeOverflow.lastSummaryCallIndex = callIndex;
			return;
		}
		const matched = this.converted?.messages.deref() === messages ? this.converted : undefined;
		this.converted = undefined;
		if (this.retryOverflow?.retryCallIndex === undefined && this.retryOverflow) {
			this.retryOverflow.retryCallIndex = callIndex;
		}
		if (!matched) {
			this.unmatchedCalls++;
			return;
		}
		const { recentFolded, ...view } = matched.sample;
		const newFoldedCount = Math.max(0, view.foldedCount - this.confirmedFoldedCount);
		if (view.foldedCount > 0) this.foldingRequests++;
		this.confirmedFoldedCount = Math.max(this.confirmedFoldedCount, view.foldedCount);
		const mappingInvalidated = view.degradedReason !== undefined && view.degradedReason !== "restore_unavailable";
		let overflowAttempt: number | undefined;
		if (mappingInvalidated && !this.invalidationRecorded) {
			this.invalidationRecorded = true;
			if (this.lastCompaction?.outcome === "succeeded" && view.degradedReason === "message_prefix_changed") {
				this.lastCompaction.mappingInvalidatedAt = callIndex;
				overflowAttempt = this.lastCompaction.attempt;
			}
		}
		this.viewCount++;
		if (this.requests.length === REQUEST_SAMPLE_LIMIT) this.requests.shift();
		this.requests.push({
			...view,
			callIndex,
			modelMessages: messages.length,
			modelEstimatedTokens: matched.estimatedTokens,
			newFoldedCount,
			newFoldedSteps: newFoldedCount ? recentFolded.slice(-newFoldedCount) : [],
			mappingInvalidated,
			...(overflowAttempt !== undefined && { overflowAttempt }),
		});
	}

	response(callIndex: number, message: AssistantMessage): void {
		if (!this.closed) this.responseIndexes.set(message, callIndex);
	}

	origin(toolIds: ReadonlyMap<string, string>): number | null {
		const calls = [...toolIds.entries()].map(([id, name]) => {
			const found = this.toolOrigins.get(id);
			return found?.name === name ? found.callIndex : null;
		});
		return typeof calls[0] === "number" && calls.every((index) => index === calls[0]) ? calls[0] : null;
	}

	callIndex(message: AssistantMessage): number | null {
		return this.responseIndexes.get(message) ?? null;
	}

	nativeResponse(message: AssistantMessage): void {
		if (this.closed) return;
		const callIndex = this.callIndex(message);
		this.lastNativeCall = callIndex;
		if (callIndex === null) return;
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			this.toolOrigins.set(part.id, this.toolOrigins.has(part.id) ? null : { callIndex, name: part.name });
			if (this.toolOrigins.size > REQUEST_SAMPLE_LIMIT * 4) {
				const oldest = this.toolOrigins.keys().next().value;
				if (oldest !== undefined) this.toolOrigins.delete(oldest);
			}
		}
	}

	observeOverflow(event: OverflowEvent): void {
		if (this.closed || event.reason !== "overflow") return;
		if (event.type === "compaction_start") {
			const sample: OverflowSample = {
				attempt: ++this.overflowCount,
				triggerCallIndex: this.lastNativeCall,
				outcome: "incomplete",
				summaryCallCount: 0,
			};
			if (this.overflow.length === DETAIL_SAMPLE_LIMIT) this.overflow.shift();
			this.overflow.push(sample);
			this.activeOverflow = sample;
			this.retryOverflow = undefined;
			return;
		}
		const active = this.activeOverflow;
		this.activeOverflow = undefined;
		if (!active) {
			// Pi emits an end without a start when its single compact-and-retry is exhausted.
			if (this.retryOverflow?.retryCallIndex === this.lastNativeCall && this.retryOverflow) {
				this.retryOverflow.retryExhausted = true;
				this.retryOverflow.retryOverflowCallIndex = this.lastNativeCall;
			} else this.overflowWithoutStart++;
			return;
		}
		active.outcome = event.aborted ? "aborted" : event.result ? "succeeded" : "failed";
		active.willRetry = event.willRetry;
		if (event.result) {
			active.tokensBefore = event.result.tokensBefore;
			active.estimatedTokensAfter = event.result.estimatedTokensAfter;
		}
		this.lastCompaction = active;
		if (event.willRetry && event.result) this.retryOverflow = active;
	}

	report() {
		return {
			estimator: "pi_messages_v1",
			providerStreamInvocations: this.requestCount,
			viewSamples: this.requests.map((entry) => ({ ...entry })),
			omittedViewSamples: this.viewCount - this.requests.length,
			unmatchedCalls: this.unmatchedCalls,
			foldingRequests: this.foldingRequests,
			confirmedFoldedCount: this.confirmedFoldedCount,
			overflow: this.overflow.map((entry) => ({ ...entry })),
			omittedOverflow: this.overflowCount - this.overflow.length,
			overflowWithoutStart: this.overflowWithoutStart,
		};
	}

	close(): void {
		this.closed = true;
		this.view = undefined;
		this.converted = undefined;
		this.requests.length = 0;
		this.overflow.length = 0;
		this.activeOverflow = undefined;
		this.retryOverflow = undefined;
		this.lastCompaction = undefined;
		this.toolOrigins.clear();
	}
}
