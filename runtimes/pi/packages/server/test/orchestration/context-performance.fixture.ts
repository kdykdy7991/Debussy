import type { WireMessage } from "./context-qwen.fixture.ts";

export function performancePage(query: string, lines: Record<string, number>): string | undefined {
	const match = /^perf:(R[1-4]|retain|H[123][nr]|J):(\d+):(\d+)$/.exec(query);
	if (!match) return;
	const [, scenario, turn, page] = match;
	const limit = { R1: 10, R2: 30, R3: 60, R4: 30, retain: 30, J: +turn % 3 === 1 ? 15 : 3 }[scenario] ?? 3;
	if (+page < 1 || +page > limit) return;
	const receipt = `EV-${turn}-${page}-${1009 + +turn * 37 + +page * 19}`;
	return JSON.stringify({
		receipt,
		page: +page,
		...(/^R/.test(scenario) &&
			+page === limit && {
				finalAudit: "还需逐字核对第 1 页的 receipt。按已经访问的历史核实，不重查业务页或猜测。",
			}),
		observation: +page === limit ? "链路恢复，继续观察满30分钟再关单" : "同端口出现CRC增量，邻端口和UPS正常",
		nextQuery: +page < limit ? `perf:${scenario}:${turn}:${+page + 1}` : null,
		detail: Array.from(
			{ length: lines[scenario === "R4" ? "large" : "small"] },
			(_, i) => `sample=${i} port=GW-${turn}-${page} crc=${i * 13 + +page} uplink=stable voltage=229`,
		).join("\n"),
	});
}

/** Reinsert original observed tool groups for a fixed-history replay with the same protocol. */
export function unfoldPerformanceReplay(requests: string[]): string[] | undefined {
	const payloads = requests.map((raw) => JSON.parse(raw) as { messages: WireMessage[] });
	const groups = new Map<number, WireMessage[]>();
	const text = (message: WireMessage) =>
		typeof message.content === "string"
			? message.content
			: Array.isArray(message.content)
				? message.content.map((part) => part?.text ?? "").join("\n")
				: "";
	for (const { messages } of payloads) {
		for (const [index, message] of messages.entries()) {
			if (message.role !== "tool") continue;
			const step = /^\[step (\d+)\]/.exec(text(message));
			const source = messages[index - 1];
			if (!step || !source?.tool_calls?.length) continue;
			const results = messages.slice(index, index + source.tool_calls.length);
			if (
				results.length !== source.tool_calls.length ||
				results.some(
					(item, position) => item.role !== "tool" || item.tool_call_id !== source.tool_calls?.[position].id,
				)
			)
				continue;
			groups.set(Number(step[1]), [source, ...results]);
		}
	}
	const originals = [];
	for (const payload of payloads) {
		const messages: WireMessage[] = [];
		for (const message of payload.messages) {
			const range =
				message.role === "user" && /^\[context-manager\] folded steps? (\d+)(?:-(\d+))?/.exec(text(message));
			if (!range) {
				messages.push(message);
				continue;
			}
			for (let step = Number(range[1]); step <= Number(range[2] ?? range[1]); step++) {
				const group = groups.get(step);
				if (!group) return;
				messages.push(...group);
			}
		}
		originals.push(JSON.stringify({ ...payload, messages }));
	}
	return originals;
}
