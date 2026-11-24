import { randomBytes } from "node:crypto";
import { type Message, type Tool, Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sha256Hex } from "../../publishing/runtime-spec/hash.ts";
import type { ContextDiagnostics } from "./diagnostics.ts";
import type { FoldingState, StepRecovery } from "./folding-state.ts";
import {
	type HistoryReader,
	type HistoryRef,
	type HistoryRow,
	type WithHistoryAccess,
	validRef,
} from "./history-ref.ts";
import {
	contentBytes,
	HISTORY_HANDLE_BYTES,
	HISTORY_HANDLE_PREVIEW,
	jsonRecord,
	MAX_RESTORE_BYTES,
	MAX_RESTORE_ITEMS,
	type RecoveryBlock,
	RESTORE_HISTORY_TOOL,
	RESTORE_STATUS_BYTES,
	storedHistoryContent,
} from "./recovery-content.ts";

type RestoreItem = { step: number } | { ref: string };
type Status = StepRecovery["status"] | "cap" | "oversized" | "not_committed" | "denied" | "unavailable";
type DiagnosticStatus = Exclude<Status, "restored">;
type Source = { step: number } | { operationId: string; sequence: string };
interface Handle {
	readonly ref: HistoryRef;
	after: string | null;
}
interface Delivery {
	readonly hash: string;
	readonly units: Map<string, Source>;
	readonly cursors: Map<Handle, string>;
	readonly sample: RestoreSample;
}
interface Draft {
	readonly body: RecoveryBlock[];
	readonly units: Map<string, Source>;
	readonly cursors: Map<Handle, string>;
	readonly statuses: Status[];
	deduplicatedUnits: number;
	readAttempts: number;
}

const RECOVERY_SAMPLE_LIMIT = 32;
interface RestoreSample {
	attempt: number;
	callIndex: number | null;
	toolIndex: number | null;
	requested: { current: number; history: number } | null;
	readAttempts: number;
	preparedUnits: number;
	preparedBytes: number;
	deduplicatedUnits: number;
	statuses: Partial<Record<DiagnosticStatus, number>>;
	delivery: "unconfirmed" | "confirmed" | "rejected" | "blocked_before_execute";
	returnedBytes?: number;
	sources?: readonly Source[];
}

export interface RecoveryReport {
	readonly requests: number;
	readonly restoredSteps: number;
	readonly restoredEvents: number;
	readonly returnedBytes: number;
	readonly statuses: Readonly<Partial<Record<DiagnosticStatus, number>>>;
	readonly recent: readonly Source[];
	readonly samples?: readonly RestoreSample[];
	readonly omittedSamples?: number;
	readonly duplicateInvocations?: number;
	readonly confirmedCalls?: number;
	readonly unconfirmedCalls?: number;
	readonly omittedSources?: number;
}

export interface RouterContext {
	readonly folding: FoldingState;
	readonly recovery: HistoryRecovery;
	readonly diagnostics?: ContextDiagnostics;
	readonly onSessionReady?: (request: ModelContextEnvelope) => void;
	readonly beforeFirstRequest?: (request: ModelContextEnvelope & { messages: readonly Message[] }) => void;
}

export interface ModelContextEnvelope {
	readonly systemPrompt?: string;
	readonly tools: readonly Tool[];
	readonly contextWindow?: number;
	readonly maxTokens?: number;
	readonly restoreAvailable: boolean;
}

const promptSchema = Type.Object(
	{
		items: Type.Array(
			Type.Union([
				Type.Object(
					{ step: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) },
					{ additionalProperties: false },
				),
				Type.Object({ ref: Type.String({ minLength: 1, maxLength: 80 }) }, { additionalProperties: false }),
			]),
			{ minItems: 1, maxItems: MAX_RESTORE_ITEMS },
		),
	},
	{ additionalProperties: false },
);

function parseItems(raw: unknown): RestoreItem[] | undefined {
	const args = jsonRecord(raw);
	if (
		!args ||
		Object.keys(args).length !== 1 ||
		!Array.isArray(args.items) ||
		args.items.length === 0 ||
		args.items.length > MAX_RESTORE_ITEMS
	)
		return;
	const items: RestoreItem[] = [];
	for (const value of args.items) {
		const item = jsonRecord(value);
		if (!item || Object.keys(item).length !== 1) return;
		if (typeof item.step === "number" && Number.isSafeInteger(item.step) && item.step >= 0)
			items.push({ step: item.step });
		else if (typeof item.ref === "string" && item.ref.length > 0 && item.ref.length <= 80)
			items.push({ ref: item.ref });
		else return;
	}
	return items;
}

export function createRestoreHistoryTool(
	recovery: HistoryRecovery,
	readStep: (step: number) => StepRecovery,
	isAvailable: () => boolean,
): ToolDefinition<typeof promptSchema> {
	return {
		name: RESTORE_HISTORY_TOOL,
		label: "Restore history",
		description:
			"Read retained historical data for a folded Step or a server-issued history reference. Does not re-run tools. Repeat a reference after cap or oversized to continue. An oversized unit was omitted.",
		parameters: promptSchema,
		prepareArguments(raw) {
			const items = parseItems(raw);
			if (!items) throw new Error("invalid: restore_history requires 1–10 items containing exactly step or ref.");
			return { items };
		},
		async execute(callId, args, signal) {
			const items = parseItems(args);
			const content = await recovery.restore(callId, items, readStep, isAvailable, signal);
			return { content, details: {} };
		},
	};
}

/** Deduplication, cursors, reservations and diagnostics live only for one Operation. */
export class HistoryRecovery {
	private readonly handles = new Map<string, Handle>();
	private readonly delivered = new Set<string>();
	private readonly reserved = new Set<string>();
	private readonly pending = new Map<string, Delivery>();
	private readonly statuses: Partial<Record<DiagnosticStatus, number>> = {};
	private readonly recent: Source[] = [];
	private readonly samples = new Map<string, RestoreSample>();
	private readonly access: WithHistoryAccess;
	private readonly signal: AbortSignal;
	private readonly maxBytes: number;
	private tail = Promise.resolve();
	private closed = false;
	private requests = 0;
	private restoredSteps = 0;
	private restoredEvents = 0;
	private returnedBytes = 0;
	private sampleCount = 0;
	private duplicateInvocations = 0;
	private confirmedCalls = 0;

	get confirmedDeliveries(): number {
		return this.confirmedCalls;
	}
	private unconfirmedCalls = 0;

	constructor(access: WithHistoryAccess, signal: AbortSignal, toolResultMaxBytes: number) {
		this.access = access;
		this.signal = signal;
		this.maxBytes = Math.min(toolResultMaxBytes, MAX_RESTORE_BYTES);
	}

	issue(ref: HistoryRef): string {
		if (this.closed || !validRef(ref)) throw new Error("Invalid history reference");
		const handle = `h_${randomBytes(HISTORY_HANDLE_BYTES).toString("base64url")}`;
		this.handles.set(handle, { ref: { ...ref, operationId: ref.operationId.toLowerCase() }, after: null });
		return handle;
	}

	restore(
		callId: string,
		items: readonly RestoreItem[] | undefined,
		readStep: (step: number) => StepRecovery,
		isAvailable: () => boolean,
		toolSignal?: AbortSignal,
	): Promise<RecoveryBlock[]> {
		const signal = toolSignal ? AbortSignal.any([this.signal, toolSignal]) : this.signal;
		const work = this.tail.then(async () => {
			this.requests++;
			const emptyDraft = (statuses: Status[] = []): Draft => ({
				body: [],
				units: new Map(),
				cursors: new Map(),
				statuses,
				readAttempts: 0,
				deduplicatedUnits: 0,
			});
			let draft = emptyDraft();
			const denied = () => this.closed || signal.aborted || !isAvailable();
			if (this.pending.has(callId)) {
				this.count("invalid");
				this.duplicateInvocations++;
				return [];
			}
			const sample = this.newSample(callId, items);
			this.unconfirmedCalls++;
			if (denied()) draft.statuses.push("denied");
			else if (!items) draft.statuses.push("invalid");
			else {
				try {
					const staged = await this.access(signal, async (read) => {
						for (const item of items) {
							if (denied()) return;
							const status =
								"step" in item
									? this.addStep(draft, item.step, readStep)
									: await this.addHistory(draft, item.ref, read);
							draft.statuses.push(status);
						}
						return draft;
					});
					if (!staged || denied()) draft = { ...emptyDraft(["denied"]), readAttempts: draft.readAttempts };
				} catch {
					draft = { ...emptyDraft([denied() ? "denied" : "unavailable"]), readAttempts: draft.readAttempts };
				}
			}
			const visible = draft.statuses.map((status) => (status === "not_committed" ? "invalid" : status));
			const out: RecoveryBlock[] = [
				{ type: "text", text: visible.map((status, i) => `${i + 1}. ${status}`).join("\n") },
				...draft.body,
			];
			for (const status of draft.statuses) {
				if (status !== "restored") this.count(status, sample);
			}
			const content = contentBytes(out) <= this.maxBytes ? out : [];
			sample.readAttempts = draft.readAttempts;
			sample.deduplicatedUnits = draft.deduplicatedUnits;
			sample.preparedBytes = contentBytes(content);
			sample.preparedUnits = content.length ? draft.units.size : 0;
			if (!this.closed && !signal.aborted) {
				const units = content.length ? draft.units : new Map<string, Source>();
				const cursors = content.length ? draft.cursors : new Map<Handle, string>();
				this.pending.set(callId, { hash: sha256Hex(JSON.stringify(content)), units, cursors, sample });
				for (const key of units.keys()) this.reserved.add(key);
			}
			return content;
		});
		this.tail = work.then(
			() => undefined,
			() => undefined,
		);
		return work;
	}

	private addStep(draft: Draft, number: number, readStep: (step: number) => StepRecovery): Status {
		const key = `step:${number}`;
		draft.readAttempts++;
		const step = readStep(number);
		if (step.status !== "restored") return step.status;
		if (this.delivered.has(key) || this.reserved.has(key) || draft.units.has(key)) {
			draft.deduplicatedUnits++;
			return "shown";
		}
		return this.addUnit(draft, key, { step: number }, step.content) ? "restored" : "cap";
	}

	private async addHistory(draft: Draft, name: string, read: HistoryReader): Promise<Status> {
		const handle = this.handles.get(name);
		if (!handle) return "invalid";
		const after = draft.cursors.get(handle) ?? handle.after;
		draft.readAttempts++;
		const rows = await read(handle.ref, after, this.maxBytes);
		if (!rows) return "not_committed";
		let status: Status = "shown";
		let waitForConfirmation = false;
		for (const row of rows.slice(0, MAX_RESTORE_ITEMS)) {
			const key = `${handle.ref.operationId}:${row.sequence}`;
			if (this.reserved.has(key)) {
				draft.deduplicatedUnits++;
				waitForConfirmation = true;
				continue;
			}
			if (this.delivered.has(key) || draft.units.has(key)) {
				draft.deduplicatedUnits++;
			} else {
				const blocks = row.valid ? this.historyContent(name, row) : undefined;
				if (!blocks || contentBytes(blocks) > this.maxBytes - RESTORE_STATUS_BYTES) {
					if (row.valid && (row.payload === null || blocks)) status = "oversized";
					else if (status !== "oversized") status = "unavailable";
				} else if (
					!this.addUnit(
						draft,
						key,
						{ operationId: handle.ref.operationId, sequence: row.sequence },
						blocks,
						row.links ? () => this.historyContent(name, row, (ref) => this.issue(ref)) : undefined,
					)
				) {
					return status === "oversized" ? status : "cap";
				} else if (status === "shown") {
					status = "restored";
				}
			}
			// Leave unconfirmed events in the next page in case the native tool result is replaced.
			if (!waitForConfirmation) draft.cursors.set(handle, row.sequence);
		}
		return rows.length > MAX_RESTORE_ITEMS && status !== "oversized" ? "cap" : status;
	}

	private addUnit(
		draft: Draft,
		key: string,
		source: Source,
		blocks: RecoveryBlock[],
		materialize?: () => RecoveryBlock[] | undefined,
	): boolean {
		if (
			draft.units.size >= MAX_RESTORE_ITEMS ||
			contentBytes([...draft.body, ...blocks]) > this.maxBytes - RESTORE_STATUS_BYTES
		)
			return false;
		draft.units.set(key, source);
		draft.body.push(...(materialize?.() ?? blocks));
		return true;
	}

	private historyContent(
		name: string,
		row: HistoryRow,
		issue: (ref: HistoryRef) => string = () => HISTORY_HANDLE_PREVIEW,
	): RecoveryBlock[] | undefined {
		if (row.event_type !== "operation.handoff") return storedHistoryContent(name, row.event_type, row.payload);
		if (!row.links) return;
		return [
			{
				type: "text",
				text: `Historical handoff ${name} (prior Operation data).\n${JSON.stringify({
					...jsonRecord(row.payload),
					history: issue(row.links.history),
					evidence: row.links.evidence.map(issue),
				})}`,
			},
		];
	}

	observeResult(
		callId: string,
		content: readonly RecoveryBlock[],
		isError: boolean,
		callIndex: number | null = null,
		toolIndex: number | null = null,
	): void {
		if (this.closed) return;
		const delivery = this.pending.get(callId);
		const existing = delivery?.sample ?? this.samples.get(callId);
		if (existing && existing.delivery !== "unconfirmed") return;
		const sample = existing ?? this.newSample(callId);
		if (existing) this.unconfirmedCalls--;
		sample.callIndex = callIndex;
		sample.toolIndex = toolIndex;
		let serialized: string | undefined;
		try {
			serialized = JSON.stringify(content);
			sample.returnedBytes = Buffer.byteLength(serialized, "utf8");
			this.returnedBytes += sample.returnedBytes;
		} catch {
			// Extension-transformed output may not be serializable. Release its reservations below.
		}
		if (!delivery) {
			sample.delivery = existing ? "rejected" : "blocked_before_execute";
			if (!existing && !this.signal.aborted && isError) {
				this.requests++;
				this.count("invalid", sample);
			}
			return;
		}
		this.pending.delete(callId);
		for (const key of delivery.units.keys()) this.reserved.delete(key);
		if (isError || this.signal.aborted || serialized === undefined || delivery.hash !== sha256Hex(serialized)) {
			sample.delivery = "rejected";
			this.count("unavailable", sample);
			return;
		}
		sample.delivery = "confirmed";
		this.confirmedCalls++;
		sample.sources = [...delivery.units.values()];
		for (const [key, source] of delivery.units) {
			this.delivered.add(key);
			if ("step" in source) this.restoredSteps++;
			else this.restoredEvents++;
			this.recent.push(source);
			if (this.recent.length > 20) this.recent.shift();
		}
		for (const [handle, cursor] of delivery.cursors) {
			if (handle.after === null || BigInt(cursor) > BigInt(handle.after)) handle.after = cursor;
		}
	}

	private newSample(callId: string, items?: readonly RestoreItem[]): RestoreSample {
		const current = items?.filter((item) => "step" in item).length ?? 0;
		const sample: RestoreSample = {
			attempt: ++this.sampleCount,
			callIndex: null,
			toolIndex: null,
			requested: items ? { current, history: items.length - current } : null,
			readAttempts: 0,
			preparedUnits: 0,
			preparedBytes: 0,
			deduplicatedUnits: 0,
			statuses: {},
			delivery: "unconfirmed",
		};
		this.samples.delete(callId);
		this.samples.set(callId, sample);
		if (this.samples.size > RECOVERY_SAMPLE_LIMIT) {
			const oldest = this.samples.keys().next().value;
			if (oldest !== undefined) this.samples.delete(oldest);
		}
		return sample;
	}

	private count(status: DiagnosticStatus, sample?: RestoreSample): void {
		this.statuses[status] = (this.statuses[status] ?? 0) + 1;
		if (sample) sample.statuses[status] = (sample.statuses[status] ?? 0) + 1;
	}

	report(): RecoveryReport {
		return {
			requests: this.requests,
			restoredSteps: this.restoredSteps,
			restoredEvents: this.restoredEvents,
			returnedBytes: this.returnedBytes,
			statuses: { ...this.statuses },
			recent: this.recent.map((source) => ({ ...source })),
			samples: [...this.samples.values()].map((sample) => ({ ...sample, statuses: { ...sample.statuses } })),
			omittedSamples: this.sampleCount - this.samples.size,
			duplicateInvocations: this.duplicateInvocations,
			confirmedCalls: this.confirmedCalls,
			unconfirmedCalls: this.unconfirmedCalls,
			omittedSources: this.restoredEvents + this.restoredSteps - this.recent.length,
		};
	}

	close(): void {
		this.closed = true;
		this.handles.clear();
		this.delivered.clear();
		this.reserved.clear();
		this.pending.clear();
		this.recent.length = 0;
		this.samples.clear();
	}
}
