import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { assistantText } from "./fold-protocol.ts";

export const RESTORE_HISTORY_TOOL = "restore_history";
export const MAX_RESTORE_ITEMS = 10;
export const MAX_RESTORE_BYTES = 64 * 1024;
// Reserve room for a status per item, even when the data uses the entire remaining budget.
export const RESTORE_STATUS_BYTES = 384;
export const HISTORY_HANDLE_BYTES = 18;
export const HISTORY_HANDLE_PREVIEW = `h_${"x".repeat(Math.ceil((HISTORY_HANDLE_BYTES * 4) / 3))}`;

export type RecoveryBlock = TextContent | ImageContent;

export function contentBytes(content: readonly RecoveryBlock[]): number {
	return Buffer.byteLength(JSON.stringify(content), "utf8");
}

export function jsonRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function storedHistoryContent(
	ref: string,
	eventType: "assistant.message" | "tool.result",
	saved: unknown,
): RecoveryBlock[] | undefined {
	const payload = jsonRecord(saved);
	if (!payload) return;
	const source = `Historical ref ${ref} (content retained by Router; external completeness unknown).`;
	if (eventType === "assistant.message") {
		return typeof payload.text === "string"
			? [
					{ type: "text", text: source },
					{ type: "text", text: payload.text },
				]
			: undefined;
	}
	const limitation =
		payload.truncated === true
			? " truncated."
			: payload.isError === true
				? " Saved error only; upstream output may be unavailable."
				: " No confirmed truncation metadata.";
	if (!Array.isArray(payload.content)) return;
	const content: RecoveryBlock[] = [{ type: "text", text: source + limitation }];
	for (const value of payload.content) {
		const block = jsonRecord(value);
		if (block?.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
		else if (block?.type === "image" && typeof block.mimeType === "string" && typeof block.data === "string") {
			content.push({ type: "image", mimeType: block.mimeType, data: block.data });
		} else return;
	}
	return content;
}

export function isToolResultTruncated(
	toolName: string,
	result: { details?: unknown; content: readonly RecoveryBlock[] },
): boolean {
	const details = jsonRecord(result.details);
	return (
		details?.resultTruncated === true ||
		details?.truncated === true ||
		jsonRecord(details?.truncation)?.truncated === true ||
		(toolName === "bash" &&
			result.content.some((part) => part.type === "text" && part.text.includes("\n[Sandbox output limit reached]")))
	);
}

export function stepContent(
	step: number,
	assistant: AssistantMessage,
	results: readonly ToolResultMessage[],
): RecoveryBlock[] {
	const content: RecoveryBlock[] = [
		{
			type: "text",
			text: `Historical Step ${step} (content preserved by this Pi session; external completeness unknown).`,
		},
	];
	const text = assistantText(assistant.content);
	if (text) content.push({ type: "text", text });
	for (const result of results) {
		content.push({ type: "text", text: `Previously observed tool result: ${result.toolName}` }, ...result.content);
	}
	return content;
}
