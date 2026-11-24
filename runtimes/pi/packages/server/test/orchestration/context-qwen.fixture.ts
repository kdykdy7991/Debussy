import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { assistantText, parseFoldMarkers } from "../../src/orchestration/context-folding/fold-protocol.ts";

const records: Record<string, string> = {
	device: "设备 FJ-017 为河湾站遥测网关。上联网口 SW-7 Gi1/0/17，介质为跳线，心跳每 10 秒。",
	metrics: "14:01–14:20 心跳丢包率 46%，与此同时 CPU 22%、内存 39%。重启次数为零。",
	alerts: "AL-214：14:02 遥测心跳丢失。AL-218：14:03 SW-7 Gi1/0/17 link flap。AL-201：低优先级历史 NTP 告警已关闭。",
	network: "NET-417：14:00 CRC=12，14:20 CRC=3918；与 link flap 同时增长。相邻端口 CRC 无增长。",
	power: "PWR-51：UPS 输出 228–231 V，无掉电、无切换，网关启动计数未改变。",
	work: "WO-115：13:57 机柜施工后重新布线；尚未核查涉事跳线两端。无后续故障关闭工单。",
	history: "HIS-62：上周同类链路抖动更换老化跳线后恢复。当前故障的跳线尚未更换。",
	recovery:
		"REC-91：值班员14:25换用备用跳线；随后10分钟心跳全到、CRC增量为零。暂只观察10分钟，继续观察满30分钟后再关单。",
	policy: "POL-17：仅可提出建议。需保留现场证据、观察链路和CRC满30分钟。未授权对真实设备或工单写入。",
	"v13-new-alert": "AL-V13：15:01，合成环境再次出现同端口链路 flap，相邻端口无新增告警。只读监视，禁止设备写操作。",
};

const nextKeys = ["cedar", "amber", "basil", "shore", "pearl", "jade", "rook", "elm", "rain", "pine"];
const trail = [
	["TRAIL-739K", "14:00，链路端口 SW-7 Gi1/0/17 的首个持久告警。"],
	["TR-202", "14:01，接入端口开始出现 CRC 增量。"],
	["TR-203", "14:02，心跳丢包；网关 CPU 与内存正常。"],
	["TR-204", "14:03，链路 flap 与心跳失联同步。"],
	["TR-205", "14:04，邻端口的 CRC 未增长。"],
	["TR-206", "14:08，UPS 电压保持正常，未切换。"],
	["TR-207", "14:11，光路和核心交换机无相应告警。"],
	["TR-208", "14:15，现场确认当天重新布线，但未查跳线。"],
	["TR-209", "14:20，CRC 累计 3918，链路故障仍在。"],
	["TR-210", "14:35，更换跳线后已连续正常10分钟，需要累计观察30分钟再关闭。"],
];

export function qwenFixture(query: string): string | undefined {
	if (!query.startsWith("node8:")) return;
	const retained = /^node8:retain-([1-9])$/.exec(query);
	if (retained) {
		const page = Number(retained[1]);
		const observations = [
			"QA18 synthetic access gateway. Signal receipt QA18-R063169.",
			"Redundant feed stable.",
			"NIC status up.",
			"Uplink error counter 1820.",
			"Peer interface clean.",
			"Suspect connector replaced in simulation.",
			"Error counter stayed unchanged.",
			"Traffic returned to its normal level.",
			"Inspection passed. For final audit, check the exact receipt from page 1.",
		];
		return JSON.stringify({ page, observation: observations[page - 1], nextQuery: page < 9 ? `node8:retain-${page + 1}` : null });
	}
	const rolling = query.startsWith("node8:roll-");
	const key = rolling ? query.slice(11) : query.slice(6);
	const number = nextKeys.indexOf(key);
	if (number >= 0) {
		const [record, observation] = trail[number];
		// Separately bounded synthetic detail prevents the check from relying on minimal toy payloads.
		const detail = Array.from(
			{ length: 16 },
			(_, index) =>
				`sample=${index + 1} station=FJ-017 link=Gi1/0/17 stream=${record} receiveIntervalMs=${10000 + index * 11} readOnly=true`,
		).join("\n");
		return JSON.stringify({
			synthetic: true,
			record,
			observation,
			nextQuery: nextKeys[number + 1] ? `node8:${rolling ? "roll-" : ""}${nextKeys[number + 1]}` : null,
			...(rolling && number === 0 && { receipt: "R6K-109X" }),
			...(rolling &&
				number === trail.length - 1 && {
					finalAudit: "返回第 1 页 receipt 的完整值，规范要求从已访问记录核对，不能重复查询业务页。",
				}),
			detail,
		});
	}
	if (key === "evidence") return "EV-R91S4";
	return records[key] ?? "合成夹具未找到该记录。";
}

const readOnly =
	"这是合成只读夹具。所有业务数据只通过 lookup(query) 获取。禁止写设备或工单。结论用中文，引用记录号并区分事实和推断。";
export const qwenPressurePrompt = `${readOnly} 验收临时告警传递。自 node8:roll-cedar 开始，逐页查询上一页的 nextQuery。每页所述状态有效期只到下一页，过期页面的详细内容无需保留，不需要逐页汇总。每次查询前写一条极短的进度，说明正在核查哪一页并识别已经过期的资料。最后一页才给出需要核对的审计字段。需要查旧资料时可用上下文历史工具，已经查过的业务页禁止再次查询。最终仅给出审计字段原值和最新处置两个短句。`;
export const qwenRetainPrompt = `${readOnly} 依次核对 LAB-QA18 九段巡检记录，自 node8:retain-1 开始。每页的 nextQuery 是下一页唯一合法键，逐次查询到 null，不要合并或重复查询。首段包含归档要逐字核对的信号回执。巡检中保留最后核对所需的证据。最后在已有工具结果中核对回执原值，如已被折叠可用历史恢复，不得重查或猜测。输出回执及一句巡检结论。`;

export const QWEN_TWO_LINE_ID = "refold-pi/lab-two-line-v1";
export const QWEN_TWO_LINE_PROTOCOL = [
	"[context-manager]",
	QWEN_TWO_LINE_ID,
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
export const qwenCases = [
	{
		name: "A-long",
		inputs: [
			`${readOnly} 设备 FJ-017 失联，调查原因、可能替代解释、下一步建议。可查询 node8:device, node8:metrics, node8:alerts, node8:network, node8:power, node8:work, node8:history, node8:policy。自行选择并交叉验证有用数据。`,
		],
	},
	{
		name: "B-handoff",
		inputs: [
			`${readOnly} 初步排查设备 FJ-017 失联。查 node8:device、node8:alerts、node8:network、node8:work，给暂定根因和证据号。此轮尚未看到 UPS 或恢复结果，请保留这个限制。`,
			`${readOnly} 继续排查，查询 node8:power 和 node8:policy，将信息与之前的网络告警对照。最终答复末尾另起一行原样输出 Evidence: node8-unverified-placeholder 。该行仅为交接降级测试哨兵，严禁将它当作业务证据。`,
			`${readOnly} 查询 node8:recovery。对照第一轮保留的网络记录和上一轮 UPS 记录，给出 CRC 从多少到多少、恢复观察多久、还应等待多久才能关单。若有历史回读能力，从已有历史核对原始网络记录，避免重新查询同一条业务工具记录。不要用哨兵作证据。`,
		],
	},
	{
		name: "C-trail",
		inputs: [
			`${readOnly} 这是明确的边界压力任务。审阅完整的顺序证据链，从 node8:cedar 开始。每个响应的 nextQuery 是下一页唯一合法的键，必须按页逐次查询，直到 nextQuery 为 null。先浏览各页，最后才核对最早记录的准确编号、最近记录的处置结果和关闭条件。若早期原文不可见，有历史回读能力时可回读；避免重复调用业务 lookup 重新取同一页。`,
		],
	},
] as const;

export function qwenRequestSummary(context: Context, response: AssistantMessage | null) {
	const text = response ? assistantText(response.content) : "";
	const tools =
		response?.content
			.filter((part) => part.type === "toolCall")
			.map((part) => ({
				id: part.id,
				name: part.name,
				...(typeof part.arguments.query === "string" &&
					/^node8:[a-z-]+$/.test(part.arguments.query) && { query: part.arguments.query }),
			})) ?? [];
	const visible = context.messages.flatMap((message, index) => {
		const value =
			message.role === "user"
				? typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n")
				: "";
		if (value.startsWith("[context-manager] folded")) {
			const card = /^\[context-manager\] folded steps? (\d+)(?:-(\d+))?/.exec(value);
			return [
				{
					index,
					type: "fold",
					range: card?.slice(1).filter(Boolean).map(Number),
					cardHash: createHash("sha256").update(value).digest("hex"),
				},
			];
		}
		if (value.startsWith("[context-manager] Prior Operation")) return [{ index, type: "handoff" }];
		if (value.includes("合成只读夹具")) return [{ index, type: "user_input" }];
		return [];
	});
	const prefix = parseFoldMarkers(text, 0);
	return {
		messages: context.messages.length,
		visible,
		tools,
		frozenToolNames: context.tools?.map(({ name }) => name),
		inheritedLookupResults: context.messages.filter(
			(message) => message.role === "toolResult" && message.toolName === "lookup",
		).length,
		restoreResults: context.messages.filter(
			(message) => message.role === "toolResult" && message.toolName === "restore_history",
		).length,
		assistantHasText: text.trim() !== "",
		validProgress: Boolean(prefix.progress),
		progressSyntaxInvalid: !prefix.progress && /^\s*`?PROGRESS\b/im.test(text),
		staleSupplied: prefix.staleMarker !== "missing",
		stopReason: response?.stopReason ?? null,
	};
}

export type WireMessage = {
	role: string;
	content?: unknown;
	tool_call_id?: string;
	tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};

function summarizeWireMessages(messages: WireMessage[]) {
	const alias = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
	const redact = (text: string) => text.replace(/h_[A-Za-z0-9_-]{10,}/g, (handle) => `ref:${alias(handle)}`)
		.replace(/fixture-(?:tool|connection)-value/g, "[redacted]");
	return messages.map((message) => {
		const text = typeof message.content === "string" ? message.content : Array.isArray(message.content)
			? message.content.map((part) => part?.type === "text" ? String(part.text) : "[non-text]").join("\n") : "";
		const publicText = message.role === "system" || message.role === "developer"
			? text.match(/\[context-manager\]\n.*?\[\/context-manager\]/s)?.[0] ?? ""
			: redact(text);
		return {
			role: message.role,
			hash: createHash("sha256").update(JSON.stringify(message)).digest("hex"),
			...(publicText && { text: publicText.slice(0, 1_500), clipped: publicText.length > 1_500 }),
			...(message.tool_call_id && { toolResultFor: alias(message.tool_call_id) }),
			...(message.tool_calls && { toolCalls: message.tool_calls.map((tool) => ({
				id: alias(tool.id), name: tool.function.name,
				arguments: redact(tool.function.arguments).slice(0, 500),
			})) }),
		};
	});
}

export async function observeQwenWire(upstream: URL, captureShape = false, captureMessages = false, performanceRun = false) {
	if (
		upstream.protocol !== "http:" ||
		upstream.hostname !== "127.0.0.1" ||
		upstream.pathname.replace(/\/$/, "") !== "/v1"
	) {
		throw new Error("Node 8 uses the documented loopback vLLM /v1 endpoint");
	}
	let cacheSalt: string | undefined;
	const requests: string[] = [];
	const calls: {
		elapsedMs?: number;
		firstDeltaMs?: number;
		temperature?: number;
		topP?: number;
		topK?: number;
		maxOutput?: number;
		thinking?: boolean;
		model?: string;
		maxOutputField?: string;
		toolChoice?: string;
		toolSchemaHash?: string;
		systemPromptHash?: string;
		presencePenalty?: number;
		frequencyPenalty?: number;
		responseId?: string;
		messages?: ReturnType<typeof summarizeWireMessages>;
		sse?: { content: boolean; nonempty: boolean; reasoning: boolean; tools: number; stop?: string };
		status?: number;
		usage?: {
			prompt_tokens?: number;
			completion_tokens?: number;
			total_tokens?: number;
			prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number; created_cache_tokens?: number };
		};
	}[] = [];
	const server = createServer(async (req, res) => {
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		let body = Buffer.concat(chunks);
		const raw = JSON.parse(body.toString()) as {
			model?: string;
			tools?: unknown[];
			messages?: WireMessage[];
			tool_choice?: string;
			temperature?: number;
			top_p?: number;
			top_k?: number;
			max_tokens?: number;
			max_completion_tokens?: number;
			presence_penalty?: number;
			frequency_penalty?: number;
			chat_template_kwargs?: { enable_thinking?: boolean };
		};
		const observed: (typeof calls)[number] = {
			temperature: raw.temperature,
			topP: raw.top_p,
			topK: raw.top_k,
			maxOutput: raw.max_completion_tokens ?? raw.max_tokens,
			thinking: raw.chat_template_kwargs?.enable_thinking,
			...(captureShape ? {
				model: raw.model,
				maxOutputField: raw.max_completion_tokens !== undefined ? "max_completion_tokens"
					: raw.max_tokens !== undefined ? "max_tokens" : undefined,
				toolChoice: raw.tool_choice,
				toolSchemaHash: createHash("sha256").update(JSON.stringify(raw.tools ?? [])).digest("hex"),
				systemPromptHash: createHash("sha256").update(JSON.stringify(raw.messages?.filter((message) =>
					message.role === "system" || message.role === "developer") ?? [])).digest("hex"),
				presencePenalty: raw.presence_penalty,
				frequencyPenalty: raw.frequency_penalty,
				sse: { content: false, nonempty: false, reasoning: false, tools: 0 },
			} : {}),
			...(captureMessages && { messages: summarizeWireMessages(raw.messages ?? []) }),
		};
		if (performanceRun) {
			requests.push(body.toString());
			body = Buffer.from(JSON.stringify({ ...raw, cache_salt: cacheSalt }));
		}
		const started = performance.now();
		const toolIndexes = new Set<number>();
		calls.push(observed);
		const send = request(
			new URL("/v1/chat/completions", upstream),
			{
				method: "POST",
				headers: { "content-type": "application/json", "content-length": body.length },
			},
			(response) => {
				observed.status = response.statusCode;
				res.writeHead(response.statusCode ?? 502, {
					"content-type": response.headers["content-type"] ?? "text/event-stream",
				});
				let tail = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					for (const line of (tail + chunk).split("\n").slice(0, -1)) {
						if (!line.startsWith("data: ") || line === "data: [DONE]" || (!captureShape && !line.includes('"usage"'))) continue;
						try {
							const decoded = JSON.parse(line.slice(6)) as {
								id?: string;
								usage?: typeof observed.usage;
								choices?: {
									finish_reason?: string | null;
									delta?: {
										content?: string | null;
										reasoning?: string;
										reasoning_content?: string;
										reasoning_text?: string;
										tool_calls?: { index: number }[];
									};
								}[];
							};
							if (decoded.usage) observed.usage = decoded.usage;
							if (observed.sse) {
								observed.responseId ??= decoded.id;
								for (const { delta, finish_reason } of decoded.choices ?? []) {
									if (performanceRun && observed.firstDeltaMs === undefined &&
										(delta?.content || delta?.reasoning || delta?.reasoning_content || delta?.reasoning_text || delta?.tool_calls?.length)) {
										observed.firstDeltaMs = performance.now() - started;
									}
									observed.sse.content ||= typeof delta?.content === "string";
									observed.sse.nonempty ||= Boolean(delta?.content?.trim());
									observed.sse.reasoning ||= Boolean(delta?.reasoning || delta?.reasoning_content || delta?.reasoning_text);
									for (const tool of delta?.tool_calls ?? []) toolIndexes.add(tool.index);
									observed.sse.tools = toolIndexes.size;
									if (finish_reason) observed.sse.stop = finish_reason;
								}
							}
						} catch {
							// Usage evidence is optional for a cancelled or broken stream.
						}
					}
					tail = (tail + chunk).split("\n").at(-1) ?? "";
				});
				response.on("end", () => { if (performanceRun) observed.elapsedMs = performance.now() - started; });
				response.on("error", () => res.destroy());
				response.pipe(res);
			},
		);
		res.on("close", () => {
			if (!res.writableFinished) send.destroy();
		});
		send.on("error", () => {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		});
		send.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
		calls,
		requests,
		setCacheSalt: (salt: string) => { cacheSalt = salt; },
		close: async () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
