import { type ContextEntry, contextEntries } from "../user-conversations/context-inspector-model.ts";
import { asRecord } from "../user-conversations/session-view-helpers.ts";

export type RouterLlmContextResponse = {
	call_index: number;
	model: string;
	started_at: string;
	completed_at: string | null;
	request: unknown;
	redacted: boolean;
	source: string;
};

export type RouterContextMarker = "fold" | "handoff" | "restore";

export type RouterContextEntry = ContextEntry & {
	readonly marker?: RouterContextMarker;
	readonly sourceDetail: string;
};

const FOLD_CARD = /^\s*\[context-manager\] folded steps?/i;
const HANDOFF_CARD = /^\s*\[context-manager\] Prior Operation/i;
const RESTORE_RESULT = /(?:^|\n)\s*(?:\d+\.\s*)?restored\b|Historical Step \d+/i;

function markerOf(text: string): RouterContextMarker | undefined {
	if (FOLD_CARD.test(text)) return "fold";
	if (HANDOFF_CARD.test(text)) return "handoff";
	if (RESTORE_RESULT.test(text)) return "restore";
	return undefined;
}

function sourceDetailOf(entry: ContextEntry, marker: RouterContextMarker | undefined): string {
	if (marker === "fold") return "Folding Card · 请求中真实存在的历史卡片";
	if (marker === "handoff") return "Handoff · 前序交接投影，不是前序原始消息";
	if (marker === "restore") return "Restore Result · 历史恢复工具结果";
	if (entry.category === "system") return "System / Developer 配置 · 请求中的系统提示词";
	if (entry.category === "tools") return "工具定义 · 表示可用能力，不代表执行";
	if (entry.category === "user") return "User 消息 · 按请求中的真实顺序";
	if (entry.category === "assistant") return "Assistant 消息 · 按请求中的真实顺序";
	if (entry.category === "tool") return "Tool 消息 · 按请求中的真实顺序";
	return "其他请求字段";
}

/** Project only the persisted request trace; no reconstructed content is added here. */
export function annotateRouterContext(request: unknown): readonly RouterContextEntry[] {
	return contextEntries(request).map((entry) => {
		const marker = markerOf(entry.text);
		return { ...entry, ...(marker ? { marker } : {}), sourceDetail: sourceDetailOf(entry, marker) };
	});
}

export function contextFoldCards(request: unknown): readonly RouterContextEntry[] {
	return annotateRouterContext(request).filter((entry) => entry.marker === "fold");
}

export function contextRestoreResults(request: unknown): readonly RouterContextEntry[] {
	return annotateRouterContext(request).filter((entry) => entry.marker === "restore");
}

export function contextMessageCount(request: unknown): number {
	const messages = asRecord(request).messages;
	return Array.isArray(messages) ? messages.length : 0;
}
