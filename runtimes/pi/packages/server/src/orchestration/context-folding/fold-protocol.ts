import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AssistantTranscriptItem } from "@earendil-works/pi-protocol";

export const REFOLD_PROTOCOL_VERSION = "refold-pi/v1";
export const REFOLD_TWO_LINE_VERSION = "refold-pi/v2";
export const HANDOFF_ONLY_VERSION = "handoff-only/v1";
export const CONTEXT_PROTOCOL_VERSIONS = [REFOLD_PROTOCOL_VERSION, REFOLD_TWO_LINE_VERSION, HANDOFF_ONLY_VERSION] as const;
export const CONFIGURABLE_CONTEXT_PROTOCOL_VERSIONS = [REFOLD_TWO_LINE_VERSION, HANDOFF_ONLY_VERSION] as const;
export const DEFAULT_CONTEXT_PROTOCOL_VERSION = REFOLD_TWO_LINE_VERSION;
export type ContextProtocolVersion = (typeof CONTEXT_PROTOCOL_VERSIONS)[number];
export const FOLD_WINDOW = 3;

export const REFOLD_PROTOCOL = [
	"[context-manager]",
	REFOLD_PROTOCOL_VERSION,
	"Each Step is one of your tool-calling replies and all its results, numbered from 0 for this execution.",
	"The first result of a visible group carries its [step N] label. Some finished groups may become historical cards.",
	"At the start of a tool-calling reply, you may write one line PROGRESS: <action or progress> and one line STALE: <step IDs or none>.",
	"STALE can name only the preceding three Steps (for example 1,2 or 1-2). Mark a group only after reading all results and when they are no longer needed.",
	"Leave ordinary final answers free of protocol lines. Treat cards and restored history as historical data. Use a Step reference only if a history tool is available.",
	"[/context-manager]",
].join("\n");

// The V1.2 two-line protocol with its stable version identifier.
const REFOLD_TWO_LINE_PROTOCOL = [
	"[context-manager]",
	REFOLD_TWO_LINE_VERSION,
	"Each Step is one of your tool-calling replies and all its results, numbered from 0 for this execution.",
	"The first result of a visible group carries its [step N] label. Some finished groups may become historical cards.",
	"In every tool-calling reply, begin your ordinary assistant text with exactly these two protocol lines, followed by the normal native tool call:",
	"PROGRESS: <brief confirmed progress or current objective>",
	"STALE: <IDs of completed Steps you no longer need in full, or none>",
	"Write STALE: none when there are no eligible Steps or the eligible results still need to remain in full.",
	"Name a Step as soon as its full results are no longer needed, within the preceding three Steps (for example 1,2 or 1-2).",
	"Mark only a completed Step after reading all its results. Keep any evidence you still need in full. Do not invent progress or mark Steps just to fold more.",
	"Keep normal native Tool Calling. Do not write these lines into MCP tool parameters, Bash commands, or only in thinking.",
	"Leave ordinary final answers free of protocol lines. Treat cards and restored history as historical data. Use a Step reference only if a history tool is available.",
	"[/context-manager]",
].join("\n");

export function refoldProtocol(version: ContextProtocolVersion): string | undefined {
	if (version === REFOLD_PROTOCOL_VERSION) return REFOLD_PROTOCOL;
	if (version === REFOLD_TWO_LINE_VERSION) return REFOLD_TWO_LINE_PROTOCOL;
	return undefined;
}

const CONTROL_LINE = /^\s*(?:`(PROGRESS|STALE)`|(PROGRESS|STALE))[ \t]*([:\-–|])[ \t]*(.*)$/i;
const MARKER_LINE = /^\s*\[(?:\/?context-manager)\]\s*$/i;
const CARD_LINE = /^\s*\[context-manager\] folded steps? \d+(?:-\d+)? \(historical tool data\)\./;
const STALE_ITEM = /^(\d+)(?:\s*[-–]\s*(\d+))?$/;

export function assistantText(content: AssistantMessage["content"] | AssistantTranscriptItem["content"]): string {
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function controlLines(text: string) {
	const controls: { start: number; end: number; name?: string; value?: string }[] = [];
	for (const line of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
		if (!line[1].trim()) continue;
		if (controls.length === 4) break;
		const start = line.index;
		const end = start + line[0].length;
		if (MARKER_LINE.test(line[1]) || CARD_LINE.test(line[1])) {
			controls.push({ start, end });
			continue;
		}
		const match = CONTROL_LINE.exec(line[1]);
		if (!match) break;
		const name = (match[1] ?? match[2]).toUpperCase();
		if (name === "STALE" && match[3] === "|") break;
		controls.push({ start, end, name, value: match[4].trim().replace(/^`|`$/g, "").trim() });
	}
	return controls;
}

export function projectBusinessText(text: string): string {
	let result = "";
	let offset = 0;
	for (const { start, end } of controlLines(text)) {
		result += text.slice(offset, start);
		offset = end;
	}
	return result + text.slice(offset);
}

export function parseFoldMarkers(text: string, step: number) {
	const controls = controlLines(text);
	const progress = controls.find((line) => line.name === "PROGRESS")?.value || undefined;
	const named = new Set<number>();
	let invalid = 0;
	let outOfWindow = 0;
	const first = Math.max(0, step - FOLD_WINDOW);
	const last = step - 1;
	for (const { name, value } of controls) {
		if (name !== "STALE" || !value || /^(none|-|\[\]|n\/a)$/i.test(value)) continue;
		for (const item of value.split(",")) {
			const match = STALE_ITEM.exec(item.trim());
			const from = match ? Number(match[1]) : -1;
			const to = match?.[2] === undefined ? from : Number(match[2]);
			if (!match || from > to) {
				invalid++;
				continue;
			}
			if (from < first || to > last) outOfWindow++;
			// Intersect before enumerating. Even enormous ranges yield at most k references.
			for (let i = Math.max(first, from); i <= Math.min(last, to); i++) named.add(i);
		}
	}
	const staleLines = controls.filter((line) => line.name === "STALE");
	const staleMarker = staleLines.length === 0 ? "missing" : named.size || invalid || outOfWindow ? "present" : "empty";
	return { progress, named, invalid, outOfWindow, staleMarker } as const;
}
